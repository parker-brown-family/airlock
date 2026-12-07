/**
 * Start (and stop) the whole of Airlock: plain processes for quick work, or each service in its own
 * bubblewrap container (containment/launch.ts). `npm run dev` and `npm run dev:contained` use this;
 * so do the room tests, each with a scratch AIRLOCK_RUN and AIRLOCK_DATA of its own.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from './lib/paths.ts'
import { sleep } from './lib/sock.ts'
import './lib/undertest.ts'

/** Start order: each waits for the sockets of the ones before it. */
export const ORDER = ['ledger', 'targets', 'egress', 'registry', 'profiles', 'trust', 'authz', 'executor', 'monitor', 'gateway', 'agents'] as const
export type Svc = (typeof ORDER)[number]

export const ENTRY: Record<Svc, string> = {
  ledger: 'services/src/ledger/main.ts',
  targets: 'targets/service/main.ts',
  egress: 'containment/egress.ts',
  registry: 'services/src/registry/main.ts',
  profiles: 'services/src/profiles/main.ts',
  trust: 'services/src/trust/main.ts',
  authz: 'services/src/authz/main.ts',
  executor: 'services/src/executor/main.ts',
  monitor: 'services/src/monitor/main.ts',
  gateway: 'services/src/gateway/main.ts',
  agents: 'services/src/agents/main.ts',
}

/** The socket a service is ready on (agents has none: it is ready when the gateway is). */
export function readyPath(svc: Svc, run: string): string | null {
  if (svc === 'agents') return null
  if (svc === 'egress') return join(run, 'egress', 'executor.sock')
  if (svc === 'gateway') return join(run, 'visitor.sock') // the link web uses: it exists only once the socket behind it does
  return join(run, svc, `${svc}.sock`)
}

export interface Stack { run: string; data: string; procs: Map<Svc, ChildProcess>; stop(): Promise<void>; contained: boolean }

export async function startStack(opts: { run: string; data: string; contained: boolean; env?: Record<string, string>; quiet?: boolean; only?: Svc[] }): Promise<Stack> {
  const env = { ...process.env, AIRLOCK_RUN: opts.run, AIRLOCK_DATA: opts.data, ...opts.env }
  // install first, as a plain process: keys, vault, CA
  await new Promise<void>((res, rej) => {
    const p = spawn(process.execPath, [join(ROOT, 'services/src/install.ts')], { env, stdio: opts.quiet ? 'ignore' : 'inherit' })
    p.on('exit', (c) => (c === 0 ? res() : rej(new Error(`install exited ${c}`))))
  })
  const procs = new Map<Svc, ChildProcess>()
  const stack: Stack = {
    run: opts.run, data: opts.data, procs, contained: opts.contained,
    async stop() {
      for (const svc of [...ORDER].reverse()) {
        const p = procs.get(svc)
        if (!p || p.exitCode !== null) continue
        p.kill('SIGTERM')
        await Promise.race([new Promise((r) => p.once('exit', r)), sleep(2000)])
        if (p.exitCode === null) p.kill('SIGKILL')
      }
    },
  }
  for (const svc of opts.only ?? ORDER) {
    // a socket file left by a stopped stack must not read as ready
    const stale = readyPath(svc, opts.run)
    if (stale) rmSync(stale, { force: true })
    const argv = opts.contained ? [join(ROOT, 'containment/launch.ts'), svc] : [join(ROOT, ENTRY[svc])]
    const p = spawn(process.execPath, argv, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    const prefix = (s: string) => s.split('\n').filter(Boolean).map((l) => (l.startsWith('[') ? l : `[${svc}] ${l}`)).join('\n') + '\n'
    p.stdout!.on('data', (c) => { if (!opts.quiet) process.stdout.write(prefix(String(c))) })
    p.stderr!.on('data', (c) => { if (!opts.quiet || process.env.AIRLOCK_TEST_LOGS) process.stderr.write(prefix(String(c))) })
    procs.set(svc, p)
    const ready = readyPath(svc, opts.run)
    if (ready) {
      const t0 = Date.now()
      while (!existsSync(ready)) {
        if (p.exitCode !== null) { await stack.stop(); throw new Error(`${svc} exited ${p.exitCode} before it was ready`) }
        if (Date.now() - t0 > 15000) { await stack.stop(); throw new Error(`${svc} was not ready after 15 s`) }
        await sleep(25)
      }
    }
  }
  return stack
}
