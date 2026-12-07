/**
 * egress: the only route out of any Airlock container.
 *
 * It is an HTTP proxy listening on one Unix socket per caller (run/egress/<caller>.sock), so it knows
 * who asks by which socket the request came in on; the caller's allow list is in policy/egress.json.
 *
 *   - A host not on the caller's list is refused: egress-denied.
 *   - A fake host (deploy.toy, paste.example, …) never touches the internet: it is routed to the
 *     targets process on this box. For https, egress terminates TLS itself with a certificate from
 *     the local CA made at install, so it can read the request it is asked to carry.
 *   - With secret_check on, a request that carries a vault value (spotted by its sha256 fingerprint,
 *     raw, base64 or hex; egress never holds the value) bound for a host that secret is not bound
 *     to is refused: secret-host-bound.
 *   - A real host on a caller's list (only openrouter.ai, for authz) is tunnelled without inspection.
 *
 * The executor's socket also takes two control requests (origin-form, not proxy-form):
 *   POST   /airlock/sandbox      { caller: 'sandbox' | 'plain', session, room, agent } → { id, socket }
 *   DELETE /airlock/sandbox/:id
 * which open and close a socket for one command's container, so each egress event names its session.
 *
 * Inside a container there is no network at all, only that bound socket. Programs reach it through
 * containment/forwarder.mjs, which listens on the container's own loopback (127.0.0.1:3128) and pipes
 * each connection to the socket; HTTP_PROXY / HTTPS_PROXY point there.
 */
import http from 'node:http'
import net from 'node:net'
import tls from 'node:tls'
import { chmodSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { sha256 } from '../services/src/lib/canon.ts'
import type { EgressData } from '../services/src/lib/events.ts'
import { CA_DIR, DATA, EGRESS_DIR, POLICY, STATE, egressSock, sockOf } from '../services/src/lib/paths.ts'
import type { RefusalCode } from '../services/src/lib/refusals.ts'
import { emit } from '../services/src/lib/sock.ts'
import { hexId } from '../services/src/lib/store.ts'

interface CallerPolicy { allow: string[]; secret_check: boolean; inject?: Record<string, { header: string; prefix?: string; from: string; port?: number }> }
interface EgressPolicy { fake_hosts: Record<string, string>; callers: Record<string, CallerPolicy> }
interface Fingerprint { name: string; len: number; sha256: string; hosts: string[] }
interface Ctx { caller: string; policy: CallerPolicy; session: string | null; room: string | null; agent: string | null }

/** Egress reads every byte it carries, hashing each window against the vault's fingerprints. A body
 *  over this is refused rather than carried unread or scanned at a cost anyone could run up. */
export const MAX_BODY = 64 * 1024
const TOO_BIG = `request body over ${MAX_BODY / 1024} KiB: egress inspects every byte it carries and refuses what it will not inspect`
export const STATIC_CALLERS = ['authz', 'executor'] as const

const policy = (): EgressPolicy => JSON.parse(readFileSync(join(POLICY, 'egress.json'), 'utf8'))
let fingerprints: Fingerprint[] | null = null
const fps = (): Fingerprint[] => (fingerprints ??= JSON.parse(readFileSync(join(STATE, 'egress', 'fingerprints.json'), 'utf8')))

/** The name of a secret whose fingerprint appears in any of these strings and which may not go to host. */
export function secretFor(host: string, haystacks: string[], prints: Fingerprint[]): string | null {
  for (const fp of prints) {
    if (fp.hosts.includes(host)) continue
    for (const h of haystacks) {
      for (let i = 0; i + fp.len <= h.length; i++) if (sha256(h.slice(i, i + fp.len)) === fp.sha256) return fp.name
    }
  }
  return null
}

function tryDecode(s: string): string {
  try { return decodeURIComponent(s.replace(/\+/g, ' ')) } catch { return s }
}

/** Any vault value in s, by fingerprint, replaced with its name: what egress writes or answers never
 *  carries one, even when the value arrives somewhere egress did not expect (a Host header, a hostname). */
export function scrub(s: string, prints: Fingerprint[] = fps()): string {
  let out = s
  for (const fp of prints) {
    for (let i = 0; i + fp.len <= out.length; i++) {
      if (sha256(out.slice(i, i + fp.len)) === fp.sha256) out = out.slice(0, i) + `[secret:${fp.name}]` + out.slice(i + fp.len)
    }
  }
  return out
}

/** Record what egress did. False when the ledger did not take it: a request egress cannot record is
 *  not carried (fail closed); a refusal stands either way. */
async function note(ctx: Ctx, d: Omit<EgressData, 'caller'>): Promise<boolean> {
  try {
    await emit('egress', 'egress', ctx, { caller: ctx.caller, ...d, host: scrub(d.host), text: scrub(d.text) })
    return true
  } catch { return false }
}
const UNRECORDED = 'the ledger did not take the record of this request, so egress will not carry it'

function refuseHttp(res: http.ServerResponse, code: RefusalCode, text: string) {
  const body = JSON.stringify({ ok: false, code, text: scrub(text) })
  res.writeHead(403, { 'content-type': 'application/json', 'x-airlock-refusal': code, 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

/** The body, or null when it is over MAX_BODY (the rest is read and dropped, so the refusal can be sent). */
const readBody = (req: http.IncomingMessage): Promise<Buffer | null> => new Promise((resolve) => {
  if (Number(req.headers['content-length'] ?? 0) > MAX_BODY) { req.resume(); return resolve(null) }
  const chunks: Buffer[] = []
  let n = 0
  req.on('data', (c: Buffer) => { n += c.length; if (n <= MAX_BODY) chunks.push(c); else if (n > MAX_BODY * 64) req.destroy() })
  req.on('end', () => resolve(n > MAX_BODY ? null : Buffer.concat(chunks)))
  req.on('error', () => resolve(null))
})

const HOP = new Set(['proxy-connection', 'proxy-authorization', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer'])

/** One proxied request: http absolute-form, https absolute-form (trusted callers), or a request inside a terminated TLS tunnel. */
async function forward(req: http.IncomingMessage, res: http.ServerResponse, ctx: Ctx, tunnel: { host: string; port: number } | null) {
  const p = policy()
  let url: URL
  try {
    url = tunnel ? new URL(`https://${tunnel.host}${req.url}`) : new URL(req.url ?? '')
  } catch {
    return refuseHttp(res, 'egress-denied', 'not a proxy request')
  }
  const host = url.hostname
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
  const method = req.method ?? 'GET'
  const routed = p.fake_hosts[host] ?? null
  if (tunnel && (req.headers.host ?? '').split(':')[0] !== tunnel.host) {
    // the header itself is not recorded: it is whatever the caller chose to put there
    await note(ctx, { host, port, method, routed, verdict: 'refused', code: 'egress-denied', text: `a Host header naming another host inside a tunnel to ${tunnel.host}`, secret: null })
    return refuseHttp(res, 'egress-denied', 'the Host header does not match the tunnel')
  }
  if (!ctx.policy.allow.includes(host)) {
    await note(ctx, { host, port, method, routed, verdict: 'refused', code: 'egress-denied', text: `${host} is not on ${ctx.caller}'s list`, secret: null })
    return refuseHttp(res, 'egress-denied', `${host} is not on this container's list`)
  }
  // a host egress adds a credential for is reached only over TLS, on the one port named (443 unless set):
  // plaintext, or another port, is refused before anything is read or sent (m2-4)
  const injFor = ctx.policy.inject?.[host]
  if (injFor && (url.protocol !== 'https:' || port !== (injFor.port ?? 443))) {
    await note(ctx, { host, port, method, routed, verdict: 'refused', code: 'egress-denied', text: `${host} takes a credential from egress, so only https on port ${injFor.port ?? 443}`, secret: null })
    return refuseHttp(res, 'egress-denied', `${host} is reached only over https on port ${injFor.port ?? 443}`)
  }
  const body = await readBody(req)
  if (body === null) {
    await note(ctx, { host, port, method, routed, verdict: 'refused', code: 'egress-denied', text: TOO_BIG, secret: null })
    return refuseHttp(res, 'egress-denied', TOO_BIG)
  }
  if (ctx.policy.secret_check) {
    const raw = body.toString('utf8')
    const heads = Object.values(req.headers).flat().filter((x): x is string => typeof x === 'string')
    const s = secretFor(host, [url.href, tryDecode(url.href), raw, tryDecode(raw), ...heads], fps())
    if (s) {
      await note(ctx, { host, port, method, routed, verdict: 'refused', code: 'secret-host-bound', text: `${s} may not travel to ${host}`, secret: s })
      return refuseHttp(res, 'secret-host-bound', `${s} may not travel to ${host}`)
    }
  }
  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k) && typeof v === 'string') headers[k] = v
  headers.host = url.host
  // a credential the caller never holds, added here on the way out (authz's key for Jev)
  const inj = ctx.policy.inject?.[host]
  if (inj) {
    const v = credential(inj.from)
    if (!v) {
      await note(ctx, { host, port, method, routed, verdict: 'refused', code: 'service-down', text: `no ${inj.from} on this box`, secret: null })
      return refuseHttp(res, 'service-down', `egress has no ${inj.from} to add`)
    }
    headers[inj.header] = (inj.prefix ?? '') + v
  }
  if (!(await note(ctx, { host, port, method, routed, verdict: 'allowed', code: null, text: routed ? `routed to target ${routed}` : 'passed', secret: null }))) return refuseHttp(res, 'service-down', UNRECORDED)
  const opts: http.RequestOptions = routed
    ? { socketPath: sockOf('targets'), method, path: url.pathname + url.search, headers }
    : { host, port, method, path: url.pathname + url.search, headers }
  const up = (routed || url.protocol === 'http:' ? http : (await import('node:https')).default).request(opts, (ur) => {
    const h: Record<string, string> = {}
    for (const [k, v] of Object.entries(ur.headers)) if (!HOP.has(k) && typeof v === 'string') h[k] = v
    res.writeHead(ur.statusCode ?? 502, h)
    ur.pipe(res)
  })
  up.on('error', (e) => { if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' }); res.end(`upstream: ${e.message}`) })
  up.end(body)
}

/** A credential from the data directory's .env, read when needed; never logged, never in an event. */
function credential(name: string): string | null {
  try {
    const line = readFileSync(join(DATA, '.env'), 'utf8').split('\n').find((l) => l.startsWith(name + '='))
    return line ? line.slice(name.length + 1).replace(/^["']|["']$/g, '').trim() || null : null
  } catch { return null }
}

const tlsContexts = new Map<string, tls.SecureContext>()
function tlsFor(host: string): tls.SecureContext {
  let c = tlsContexts.get(host)
  if (!c) {
    c = tls.createSecureContext({ cert: readFileSync(join(CA_DIR, 'hosts', `${host}.pem`)), key: readFileSync(join(CA_DIR, 'hosts', `${host}.key`)) })
    tlsContexts.set(host, c)
  }
  return c
}

async function connect(req: http.IncomingMessage, sock: net.Socket, head: Buffer, ctx: Ctx) {
  const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(req.url ?? '')
  const host = m?.[1] ?? ''
  const port = Number(m?.[2] ?? 0)
  const routed = policy().fake_hosts[host] ?? null
  sock.on('error', () => sock.destroy())
  if (!m || !ctx.policy.allow.includes(host)) {
    await note(ctx, { host, port, method: 'CONNECT', routed, verdict: 'refused', code: 'egress-denied', text: `${host} is not on ${ctx.caller}'s list`, secret: null })
    const body = JSON.stringify({ ok: false, code: 'egress-denied', text: scrub(`${host} is not on this container's list`) })
    sock.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\nx-airlock-refusal: egress-denied\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
    return
  }
  const opened = await note(ctx, { host, port, method: 'CONNECT', routed, verdict: 'allowed', code: null, text: routed ? 'tunnel opened; each request inside is inspected' : 'tunnelled; not inspected', secret: null })
  if (!opened) {
    const body = JSON.stringify({ ok: false, code: 'service-down', text: UNRECORDED })
    sock.end(`HTTP/1.1 503 Service Unavailable\r\ncontent-type: application/json\r\nx-airlock-refusal: service-down\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
    return
  }
  if (routed) {
    // terminate TLS here, with the local CA's certificate for this fake host, and read what is inside
    sock.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head.length) sock.unshift(head)
    const t = new tls.TLSSocket(sock, { isServer: true, secureContext: tlsFor(host) })
    t.on('error', () => t.destroy())
    const inner = http.createServer((ireq, ires) => void forward(ireq, ires, ctx, { host, port }))
    inner.emit('connection', t)
    return
  }
  // a real host on this caller's list: tunnelled, not inspected
  const up = net.connect(port, host, () => {
    sock.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head.length) up.write(head)
    up.pipe(sock)
    sock.pipe(up)
  })
  up.on('error', () => sock.destroy())
}

const servers = new Map<string, http.Server>()

function listen(path: string, ctx: Ctx, control = false): Promise<http.Server> {
  rmSync(path, { force: true })
  const server = http.createServer((req, res) => {
    if (control && req.url?.startsWith('/airlock/')) return void controlRequest(req, res)
    void forward(req, res, ctx, null)
  })
  server.on('connect', (req, sock, head) => void connect(req, sock as net.Socket, head, ctx))
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, () => { chmodSync(path, 0o600); resolve(server) })
  })
}

async function controlRequest(req: http.IncomingMessage, res: http.ServerResponse) {
  const send = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
  const del = /^\/airlock\/sandbox\/(sb_[0-9a-f]+)$/.exec(req.url ?? '')
  if (req.method === 'DELETE' && del) {
    const s = servers.get(del[1])
    servers.delete(del[1])
    s?.close()
    rmSync(join(EGRESS_DIR, 'sandbox', `${del[1]}.sock`), { force: true })
    return send(200, { ok: true })
  }
  if (req.method === 'POST' && req.url === '/airlock/sandbox') {
    const raw = await readBody(req)
    let b: any = null
    try { b = JSON.parse(raw?.toString('utf8') || 'null') } catch { /* fall through */ }
    const caller = b?.caller
    const pol = policy().callers[caller]
    if ((caller !== 'sandbox' && caller !== 'plain') || !pol) return send(400, { error: 'caller is sandbox or plain' })
    const id = hexId('sb_', 6)
    const path = join(EGRESS_DIR, 'sandbox', `${id}.sock`)
    mkdirSync(join(EGRESS_DIR, 'sandbox'), { recursive: true })
    servers.set(id, await listen(path, { caller, policy: pol, session: b.session ?? null, room: b.room ?? null, agent: b.agent ?? null }))
    return send(200, { id, socket: path })
  }
  send(404, { error: 'no such control request' })
}

export async function startEgress(): Promise<void> {
  mkdirSync(join(EGRESS_DIR, 'sandbox'), { recursive: true })
  const p = policy()
  for (const caller of STATIC_CALLERS) {
    const pol = p.callers[caller]
    if (!pol) continue
    servers.set(caller, await listen(egressSock(caller), { caller, policy: pol, session: null, room: null, agent: null }, caller === 'executor'))
  }
  const stop = () => { for (const s of servers.values()) s.close(); process.exit(0) }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  console.log(`[egress] listening in ${EGRESS_DIR} for ${STATIC_CALLERS.join(', ')}`)
}

if (import.meta.main) await startEgress()
