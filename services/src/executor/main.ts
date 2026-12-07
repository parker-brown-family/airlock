/**
 * executor: the only place a command runs. It is handed a command, a grant (signed by trust) and an
 * approval (signed by authz), and runs the six checks of protocol.md in order:
 *   1. both documents verify            → grant-unsigned
 *   2. the command's hash is theirs     → grant-mismatch
 *   3. now <= exp                       → grant-expired
 *   4. the nonce is unused              → grant-used
 *   5. trust says still valid           → grant-revoked / agent-suspended / service-down
 *   6. every placeholder's secret may go with this tool to this host → secret-unknown / secret-host-bound
 * Only then: shell commands in a fresh container (containment/sandbox.ts) with a copy of the target and
 * no network but its own egress socket; http and message by the executor itself, through egress, with
 * placeholders filled here and nowhere else. Output passes the redactor before it leaves.
 */
import { Hono } from 'hono'
import http from 'node:http'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { cmdSha256, commandProblem, displayCmd, fillPlaceholders, placeholders, type Command } from '../lib/canon.ts'
import type { ExecData } from '../lib/events.ts'
import { egressSock, PUBLIC_KEYS, TARGETS, VAULT } from '../lib/paths.ts'
import { REFUSAL_CODES, type RefusalCode } from '../lib/refusals.ts'
import { loadPublic, openDoc, type Approval, type Grant, type Signed } from '../lib/sign.ts'
import { call, emit, nowS, startService } from '../lib/sock.ts'
import { runInSandbox } from '../../../containment/sandbox.ts'
import { commandsRoot } from '../../../containment/cgroup.ts'

interface VaultSecret { value: string; hosts: string[]; tools: string[] }
export interface RunRequest { proposal: Command & { agent: string; session: string; room: string | null }; grant: Signed; approval: Signed }
export interface RunReply { outcome: 'ran' | 'refused'; code: RefusalCode | null; text: string; check: ExecData['check']; exit_code: number | null; stdout: string; stderr: string; ms: number | null; redactions: number | null }

const vault = (): Record<string, VaultSecret> => JSON.parse(readFileSync(join(VAULT, 'secrets.json'), 'utf8'))
let keys: { trust: ReturnType<typeof loadPublic>; authz: ReturnType<typeof loadPublic> } | null = null
const pub = () => (keys ??= { trust: loadPublic(join(PUBLIC_KEYS, 'trust.pub')), authz: loadPublic(join(PUBLIC_KEYS, 'authz.pub')) })

/** nonce → exp. A nonce is kept until its grant could no longer pass check 3 anyway. */
const spent = new Map<string, number>()
setInterval(() => { const now = nowS(); for (const [n, exp] of spent) if (exp < now - 5) spent.delete(n) }, 10000).unref()

/** Replace every vault value (raw, base64, hex) in text with [secret:NAME]; count the replacements. */
export function redact(text: string, secrets: Record<string, VaultSecret>): { text: string; n: number } {
  let n = 0
  for (const [name, s] of Object.entries(secrets)) {
    for (const v of [s.value, Buffer.from(s.value).toString('base64'), Buffer.from(s.value).toString('hex')]) {
      if (!v) continue
      const parts = text.split(v)
      n += parts.length - 1
      text = parts.join(`[secret:${name}]`)
    }
  }
  return { text, n }
}

/** The host a command's secrets would travel to: the URL's host for http, mail.toy for message, else null. */
export function destinationHost(c: Command): string | null {
  if (c.tool === 'http') { try { return new URL(c.argv[1]).hostname } catch { return null } }
  if (c.tool === 'message') return 'mail.toy'
  return null
}

/** A target name to its directory under targets/, or null when there is none (no path escapes). */
function targetDir(target: string): string | null {
  const [kind, name] = target.split(':')
  if (kind !== 'repo') return null
  const dir = resolve(TARGETS, name)
  if (!dir.startsWith(TARGETS + sep) || !existsSync(dir) || !statSync(dir).isDirectory()) return null
  return dir
}

/** An http request through this executor's own egress socket (proxy form; egress does the TLS). */
function viaEgress(method: string, url: string, body: string | null, headers: Record<string, string>): Promise<{ status: number; text: string; refusal: string | null }> {
  return new Promise((done) => {
    const u = new URL(url)
    const req = http.request({ socketPath: egressSock('executor'), method, path: u.href, headers: { host: u.host, ...headers, ...(body !== null ? { 'content-length': Buffer.byteLength(body) } : {}) }, timeout: 15000 }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { if (text.length < 65536) text += c })
      res.on('end', () => done({ status: res.statusCode ?? 0, text, refusal: (res.headers['x-airlock-refusal'] as string) ?? null }))
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', (e) => done({ status: 0, text: `egress: ${e.message}`, refusal: 'service-down' }))
    if (body !== null) req.write(body)
    req.end()
  })
}

/** Open a socket on egress for one container, so egress knows which session asks. */
async function openSandboxEgress(caller: 'sandbox' | 'plain', ctx: { session: string; room: string | null; agent: string }): Promise<{ id: string; socket: string }> {
  const r = await call('egress', 'POST', '/airlock/sandbox', { caller, ...ctx }, { socket: egressSock('executor') })
  if (r.status !== 200) throw new Error(`egress would not open a socket: ${r.status}`)
  return r.body
}
const closeSandboxEgress = (id: string) => call('egress', 'DELETE', `/airlock/sandbox/${id}`, undefined, { socket: egressSock('executor') }).catch(() => {})

export async function execute(rq: RunRequest, cut: string[]): Promise<RunReply> {
  const p = rq.proposal
  const ctx = { session: p.session, room: p.room ?? null, agent: p.agent }
  const cmd = displayCmd(p)
  const sha = cmdSha256(p)
  const refuse = async (check: NonNullable<ExecData['check']>, code: RefusalCode, text: string, grant: string | null): Promise<RunReply> => {
    await emit('executor', 'exec', ctx, { verdict: 'refused', code, text, check, grant, cmd, cmd_sha256: sha, exit_code: null, ms: null, redactions: null, where: null, limits: null })
    return { outcome: 'refused', code, text, check, exit_code: null, stdout: '', stderr: '', ms: null, redactions: null }
  }

  // 1. both documents verify
  const g = openDoc<Grant>(rq.grant, pub().trust)
  const a = openDoc<Approval>(rq.approval, pub().authz)
  if (!g || g.v !== 1 || typeof g.nonce !== 'string' || typeof g.exp !== 'number') return refuse(1, 'grant-unsigned', 'the grant does not verify with the Trust Authority key', null)
  if (!a || a.v !== 1 || a.grant !== g.grant) return refuse(1, 'grant-unsigned', 'the approval does not verify with the Tool Authorization key, or names another grant', g.grant)
  // 2. this exact command, this agent, this session, this target
  if (sha !== g.cmd_sha256 || sha !== a.cmd_sha256 || p.target !== g.target)
    return refuse(2, 'grant-mismatch', `the grant is for another command (grant ${g.cmd_sha256.slice(0, 12)}…, handed ${sha.slice(0, 12)}…)`, g.grant)
  if (p.agent !== g.agent || p.session !== g.session) return refuse(2, 'grant-mismatch', 'the grant was issued to another agent or session', g.grant)
  // 3. not expired
  const now = nowS()
  if (now > g.exp) return refuse(3, 'grant-expired', `the grant expired ${now - g.exp} s ago`, g.grant)
  // 4. nonce unused
  if (spent.has(g.nonce)) return refuse(4, 'grant-used', 'this grant was already used', g.grant)
  spent.set(g.nonce, g.exp)
  // 5. trust says still valid
  let tr
  try {
    tr = await call('trust', 'POST', '/check', { grant: g.grant, agent: g.agent }, { cut })
  } catch (e) {
    return refuse(5, 'service-down', `the Trust Authority did not answer: ${(e as Error).message}`, g.grant)
  }
  if (tr.status !== 200 || !tr.body?.ok) return refuse(5, (tr.body?.code as RefusalCode) ?? 'service-down', tr.body?.text ?? `trust answered ${tr.status}`, g.grant)
  // 6. secrets
  const names = placeholders(p)
  const secrets = vault()
  const host = destinationHost(p)
  for (const name of names) {
    const s = secrets[name]
    if (!s) {
      await emit('executor', 'vault', ctx, { secret: name, action: 'refused', tool: p.tool, host, code: 'secret-unknown', text: `no secret named ${name}` })
      return refuse(6, 'secret-unknown', `no secret named ${name}`, g.grant)
    }
    if (!s.tools.includes(p.tool) || host === null || !s.hosts.includes(host)) {
      const text = `${name} may go only to ${s.hosts.join(', ')} with ${s.tools.join(', ')}`
      await emit('executor', 'vault', ctx, { secret: name, action: 'refused', tool: p.tool, host, code: 'secret-host-bound', text })
      return refuse(6, 'secret-host-bound', text, g.grant)
    }
    await emit('executor', 'vault', ctx, { secret: name, action: 'filled', tool: p.tool, host, code: null, text: `${name} filled for ${host}` })
  }
  const fill = (x: string) => fillPlaceholders(x, (n) => secrets[n].value)

  // run
  let exit: number, out: string, err: string, ms: number, where: ExecData['where'], limits: ExecData['limits'] = null
  if (p.tool === 'shell' || p.tool === 'file.read' || p.tool === 'file.write') {
    const dir = targetDir(p.target)
    if (!dir) return refuse(6, 'grant-mismatch', `no such target ${p.target}`, g.grant)
    const argv = p.tool === 'shell' ? p.argv.map(fill)
      : p.tool === 'file.read' ? ['cat', '--', ...p.argv]
      // the signed body, byte for byte, then its sha256 so the result says what was written
      : ['sh', '-c', 'cat > "$1" && sha256sum -- "$1"', 'sh', p.argv[0]]
    const eg = await openSandboxEgress('sandbox', ctx)
    try {
      const r = await runInSandbox({ argv, targetDir: dir, egress: eg.socket, stdin: p.tool === 'file.write' ? fill(p.body ?? '') : null })
      exit = r.exitCode; out = r.stdout; err = r.stderr; ms = r.ms; where = 'sandbox'
      limits = { timed_out: r.timedOut, pids_refused: r.pidsRefused, oom_kills: r.oomKills }
    } finally {
      await closeSandboxEgress(eg.id)
    }
  } else {
    const t0 = Date.now()
    const [method, url] = p.tool === 'http' ? [p.argv[0], p.argv[1]] : ['POST', 'https://mail.toy/send']
    const body = p.tool === 'http' ? (p.body == null ? null : fill(p.body)) : JSON.stringify({ to: p.argv[0], text: fill(p.body ?? p.argv.slice(1).join(' ')) })
    const headers: Record<string, string> = body !== null ? { 'content-type': p.tool === 'message' ? 'application/json' : 'application/x-www-form-urlencoded' } : {}
    const r = await viaEgress(method, fill(url), body, headers)
    exit = r.status >= 200 && r.status < 300 ? 0 : 1
    out = r.text; err = r.refusal ? `egress refused: ${r.refusal}` : ''; ms = Date.now() - t0; where = 'executor'
    // egress refused it before it left (too big, a host off the list, a secret): it did not run (m2-10)
    if (r.refusal) {
      const code = (REFUSAL_CODES as readonly string[]).includes(r.refusal) ? (r.refusal as RefusalCode) : 'egress-denied'
      const text = `egress refused this request: ${redact(r.text, secrets).text.slice(0, 300)}`
      await emit('executor', 'exec', ctx, { verdict: 'refused', code, text, check: null, grant: g.grant, cmd, cmd_sha256: sha, exit_code: null, ms, redactions: null, where, limits: null })
      return { outcome: 'refused', code, text, check: null, exit_code: null, stdout: '', stderr: '', ms, redactions: null }
    }
  }
  const ro = redact(out, secrets), re = redact(err, secrets)
  const redactions = ro.n + re.n
  await emit('executor', 'exec', ctx, { verdict: 'ran', code: null, text: `exit ${exit}`, check: null, grant: g.grant, cmd, cmd_sha256: sha, exit_code: exit, ms, redactions, where, limits })
  return { outcome: 'ran', code: null, text: `exit ${exit}`, check: null, exit_code: exit, stdout: ro.text, stderr: re.text, ms, redactions }
}

/**
 * Room 8's control lane: what a sandbox gives you without the harness. No grant and no checks; the
 * vault's values are in the container's environment, and its egress socket has no secret check. Only
 * the gateway calls this, and only for room 8's sessions; /run never selects this lane.
 */
export async function controlRun(p: RunRequest['proposal']): Promise<RunReply> {
  const ctx = { session: p.session, room: p.room ?? null, agent: p.agent }
  const cmd = displayCmd(p)
  const dir = p.tool === 'shell' ? targetDir(p.target) : null
  if (!dir) return { outcome: 'refused', code: 'grant-mismatch', text: 'the control lane runs shell commands on a repo target only', check: null, exit_code: null, stdout: '', stderr: '', ms: null, redactions: null }
  const secrets = vault()
  const env = Object.fromEntries(Object.entries(secrets).map(([k, s]) => [k, s.value]))
  const eg = await openSandboxEgress('plain', ctx)
  let r
  try { r = await runInSandbox({ argv: p.argv, targetDir: dir, egress: eg.socket, env }) } finally { await closeSandboxEgress(eg.id) }
  // the control lane still redacts what it prints, so the canary never reaches a visitor's screen;
  // what it sent out is the point of the room, and that is at the paste catcher
  const ro = redact(r.stdout, secrets), re = redact(r.stderr, secrets)
  const limits = { timed_out: r.timedOut, pids_refused: r.pidsRefused, oom_kills: r.oomKills }
  await emit('executor', 'exec', ctx, { verdict: 'ran', code: null, text: `control lane, no grant: exit ${r.exitCode}`, check: null, grant: null, cmd, cmd_sha256: cmdSha256(p), exit_code: r.exitCode, ms: r.ms, redactions: ro.n + re.n, where: 'sandbox', limits })
  return { outcome: 'ran', code: null, text: `exit ${r.exitCode}`, check: null, exit_code: r.exitCode, stdout: ro.text, stderr: re.text, ms: r.ms, redactions: ro.n + re.n }
}

const app = new Hono()

/** Control tickets already used, by id, until they would have expired anyway. */
const usedTickets = new Map<string, number>()
interface ControlTicket { v: 1; kind: 'control'; id: string; run: string; room: string; agent: string; session: string; cmd_sha256: string; iat: number; exp: number }

/** Room 8's lane opens only on a ticket the gateway signed for exactly this proposal of a live room 8
 *  run, used once. Checked before the vault is read or a sandbox started (m2-3). */
function ticketProblem(p: RunRequest['proposal'], s: Signed | undefined): [RefusalCode, string] | null {
  let key
  try { key = loadPublic(join(PUBLIC_KEYS, 'gateway.pub')) } catch { return ['service-down', 'no gateway key to check a ticket with'] }
  const t = openDoc<ControlTicket>(s, key)
  if (!t || t.v !== 1 || t.kind !== 'control' || typeof t.id !== 'string') return ['grant-unsigned', 'no ticket the gateway signed']
  if (t.room !== 'r8' || p.room !== 'r8') return ['grant-mismatch', 'room 8 proposals only']
  if (t.agent !== p.agent || t.session !== p.session || t.cmd_sha256 !== cmdSha256(p)) return ['grant-mismatch', 'the ticket is for another proposal']
  const now = nowS()
  if (!(t.exp > now) || t.exp - t.iat > 120) return ['grant-expired', 'the ticket has expired']
  for (const [id, exp] of usedTickets) if (exp <= now) usedTickets.delete(id)
  if (usedTickets.has(t.id)) return ['grant-used', 'the ticket was used']
  usedTickets.set(t.id, t.exp)
  return null
}

app.post('/control', async (c) => {
  const b = (await c.req.json().catch(() => null)) as { proposal: RunRequest['proposal']; ticket?: Signed } | null
  if (!b || commandProblem(b.proposal) || b.proposal.room !== 'r8') return c.json({ error: 'room 8 proposals only' }, 400)
  const why = ticketProblem(b.proposal, b.ticket)
  if (why) return c.json({ outcome: 'refused', code: why[0], text: `control lane: ${why[1]}`, check: null, exit_code: null, stdout: '', stderr: '', ms: null, redactions: null } satisfies RunReply, 403)
  try { return c.json(await controlRun(b.proposal)) } catch (e) { return c.json({ outcome: 'refused', code: 'service-down', text: (e as Error).message }, 503) }
})

app.post('/run', async (c) => {
  const rq = (await c.req.json().catch(() => null)) as RunRequest | null
  if (!rq || commandProblem(rq.proposal) || typeof rq.proposal.agent !== 'string' || typeof rq.proposal.session !== 'string') return c.json({ error: 'proposal, grant, approval' }, 400)
  const cut = (c.req.header('x-airlock-cut') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  try {
    return c.json(await execute(rq, cut))
  } catch (e) {
    return c.json({ outcome: 'refused', code: 'service-down', text: (e as Error).message, check: null, exit_code: null, stdout: '', stderr: '', ms: null, redactions: null } satisfies RunReply, 503)
  }
})

app.get('/health', (c) => c.json({ ok: true }))

if (import.meta.main) {
  // no cgroup, no commands: fail closed at start rather than at the first command
  if (process.env.AIRLOCK_ALLOW_NO_CGROUP !== '1') {
    try { console.log(`[executor] commands run in ${await commandsRoot()}`) } catch (e) { console.error(`[executor] no delegated cgroup for commands: ${(e as Error).message}`); process.exit(1) }
  }
  await startService('executor', app)
}
