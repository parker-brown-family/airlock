/**
 * launch: start one Airlock service inside its own bubblewrap container.
 *
 *   node containment/launch.ts <service>        (npm run dev:contained does this for every service)
 *   node containment/launch.ts --print <service> prints the bwrap arguments and exits
 *
 * Every container gets: its own empty network (--unshare-all: net, pid, ipc, uts, user, cgroup), no
 * capabilities, --die-with-parent, --new-session, /usr and the Node install read-only, the code
 * read-only, a private /tmp — and only the data mounts docs/contracts/layout.md lists for it. Only
 * egress shares the host network, and only egress's list decides where it goes.
 *
 * Sockets: services bind $AIRLOCK_RUN read-write (they serve on it and call each other), but the
 * egress directory is covered with an empty tmpfs and only that service's own egress socket is bound
 * back, so no service can pose as another to egress. The agents container gets no run directory at
 * all: one bound socket, gateway.sock.
 *
 * The executor is the one exception to --unshare-all: it keeps the host's cgroup namespace, and this
 * launcher (which still has the user bus) adopts itself into a delegated scope first and binds that
 * scope's commands cgroup into the container at /run/airlock/cgroup, so the executor can give every
 * command its own process, memory and CPU caps (containment/cgroup.ts).
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { CA_DIR, DATA, DISPATCH_KEY, EGRESS_DIR, KEYS, LEDGER_DIR, POLICY, PUBLIC_KEYS, ROOT, RUN, STATE, VAULT, egressSock, sockDir } from '../services/src/lib/paths.ts'
import { ENTRY, ORDER, type Svc } from '../services/src/stack.ts'
import { delegateSelf } from './cgroup.ts'
import { linkVisitor } from '../services/src/lib/sock.ts'

export const CONTAINER_CGROUP = '/run/airlock/cgroup'

const NODE_DIR = dirname(dirname(process.execPath))
const CODE = ['services', 'containment', 'rooms', 'targets', 'node_modules', 'package.json']

type Mount = ['ro' | 'rw', string]

/** What each service may see beyond the code. The containment tests read this table. */
export function mountsFor(svc: Svc): Mount[] {
  switch (svc) {
    case 'ledger': return [['rw', LEDGER_DIR]]
    case 'registry': return [['rw', join(STATE, 'registry')]]
    case 'profiles': return [['ro', POLICY]]
    case 'authz': return [['ro', join(KEYS, 'authz.key')]]
    case 'trust': return [['ro', join(KEYS, 'trust.key')], ['rw', join(STATE, 'trust')]]
    case 'executor': return [['ro', PUBLIC_KEYS], ['ro', VAULT], ['ro', join(CA_DIR, 'ca.pem')]]
    case 'monitor': return []
    case 'gateway': return [['ro', DISPATCH_KEY], ['ro', join(KEYS, 'gateway.key')]]
    case 'agents': return []
    case 'egress': return [['ro', join(POLICY, 'egress.json')], ['ro', join(STATE, 'egress')], ['ro', join(CA_DIR, 'hosts')]]
    case 'targets': return [['rw', join(STATE, 'targets')], ['ro', join(STATE, 'egress')]]
  }
}

/** The socket directories each service listens in (docs/contracts/layout.md, socket column). */
export const LISTENS: Record<Svc, string[]> = {
  ledger: ['ledger'], targets: ['targets'], egress: [], registry: ['registry'], profiles: ['profiles'], trust: ['trust'],
  authz: ['authz'], executor: ['executor'], monitor: ['monitor'], gateway: ['gateway', 'visitor'], agents: [],
}
/** The socket directories each service may reach (layout.md, reaches column); egress's per-caller
 *  doors are bound separately. containment/tests/matrix.test.ts checks the result against the contract. */
export const REACHES: Record<Svc, string[]> = {
  ledger: [], targets: [], egress: ['ledger', 'targets'], registry: ['ledger'], profiles: ['ledger'], trust: ['registry', 'ledger'],
  authz: ['profiles', 'registry', 'trust', 'ledger'], executor: ['trust', 'ledger'], monitor: ['ledger', 'registry', 'trust'],
  gateway: ['registry', 'authz', 'executor', 'ledger'], agents: ['gateway'],
}

export function serviceArgs(svc: Svc, commandsCgroup: string | null = null): string[] {
  const ns = svc === 'executor' ? ['--unshare-user', '--unshare-ipc', '--unshare-pid', '--unshare-net', '--unshare-uts'] : ['--unshare-all']
  const a = [...ns, '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/bin', '/sbin',
    '--ro-bind', NODE_DIR, NODE_DIR, '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp']
  if (svc === 'egress') {
    // the one container with the host's network: it needs to resolve and reach the real hosts on its list
    a.push('--share-net')
    for (const f of ['/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf', '/etc/ssl', '/etc/ca-certificates']) if (existsSync(f)) a.push('--ro-bind', f, f)
  }
  for (const c of CODE) a.push('--ro-bind', join(ROOT, c), join(ROOT, c))
  // an empty runtime directory, then only this service's own socket directories and those it reaches
  a.push('--tmpfs', RUN)
  // -try: a directory not made yet is a service not reachable, which is the closed side of the door
  for (const d of LISTENS[svc]) a.push('--bind-try', sockDir(d), sockDir(d))
  for (const d of REACHES[svc]) a.push('--ro-bind-try', sockDir(d), sockDir(d))
  if (svc === 'egress') a.push('--bind', EGRESS_DIR, EGRESS_DIR)
  if (svc === 'authz') a.push('--ro-bind', egressSock('authz'), egressSock('authz'))
  if (svc === 'executor') a.push('--ro-bind', egressSock('executor'), egressSock('executor'), '--bind', join(EGRESS_DIR, 'sandbox'), join(EGRESS_DIR, 'sandbox'))
  for (const [mode, path] of mountsFor(svc)) a.push(mode === 'ro' ? '--ro-bind' : '--bind', path, path)
  // egress alone may read the credentials it adds on the way out; optional, since a box without them simply has no live Jev
  if (svc === 'egress' && existsSync(join(DATA, '.env'))) a.push('--ro-bind', join(DATA, '.env'), join(DATA, '.env'))
  a.push('--clearenv', '--setenv', 'PATH', `${NODE_DIR}/bin:/usr/bin`, '--setenv', 'HOME', '/tmp', '--setenv', 'AIRLOCK_RUN', RUN, '--setenv', 'AIRLOCK_DATA', DATA, '--setenv', 'AIRLOCK_POLICY', POLICY, '--setenv', 'AIRLOCK_CONTAINED', '1')
  for (const [k, v] of Object.entries(process.env)) if (k.startsWith('AIRLOCK_') && !['AIRLOCK_RUN', 'AIRLOCK_DATA', 'AIRLOCK_POLICY', 'AIRLOCK_CGROUP', 'AIRLOCK_DISPATCH_KEY'].includes(k) && v !== undefined) a.push('--setenv', k, v)
  // the agents service is handed the dispatch key by value: its container mounts no state at all
  if (svc === 'agents' && existsSync(DISPATCH_KEY)) a.push('--setenv', 'AIRLOCK_DISPATCH_KEY', readFileSync(DISPATCH_KEY, 'utf8').trim())
  // after --clearenv, or the variable is wiped
  if (commandsCgroup) a.push('--bind', commandsCgroup, CONTAINER_CGROUP, '--setenv', 'AIRLOCK_CGROUP', CONTAINER_CGROUP)
  a.push('--', process.execPath, join(ROOT, ENTRY[svc]))
  return a
}

/** Directories a service's mounts need before bwrap can bind them. */
function prepare(svc: Svc) {
  // every directory a bind needs must exist before the container starts; a service not yet up is simply not answering
  for (const d of [...LISTENS[svc], ...REACHES[svc]]) mkdirSync(sockDir(d), { recursive: true })
  if (svc === 'gateway') linkVisitor()
  for (const d of [RUN, LEDGER_DIR, join(STATE, 'registry'), join(STATE, 'trust'), join(STATE, 'targets'), join(EGRESS_DIR, 'sandbox')]) mkdirSync(d, { recursive: true })
  for (const [, path] of mountsFor(svc)) if (!existsSync(path)) throw new Error(`${svc}: ${path} is missing; run npm run install first`)
}

if (import.meta.main) {
  const print = process.argv.includes('--print')
  const svc = process.argv.filter((x) => !x.startsWith('--')).at(2) as Svc
  if (!ORDER.includes(svc)) { console.error(`usage: launch.ts [--print] <${ORDER.join('|')}>`); process.exit(2) }
  if (print) { console.log(['bwrap', ...serviceArgs(svc)].join(' \\\n  ')); process.exit(0) }
  prepare(svc)
  const cg = svc === 'executor' && process.env.AIRLOCK_ALLOW_NO_CGROUP !== '1' ? await delegateSelf('executor') : null
  const child = spawn('bwrap', serviceArgs(svc, cg), { stdio: 'inherit' })
  const stop = () => { child.kill('SIGKILL'); process.exit(0) }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  child.on('exit', (code, sig) => process.exit(code ?? (sig ? 1 : 0)))
}
