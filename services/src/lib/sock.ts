/**
 * Services talk over Unix sockets in $AIRLOCK_RUN. This is the one client and the one server helper.
 * A service that does not answer is ServiceDown, and the caller refuses with `service-down`: fail closed.
 */
import http from 'node:http'
import { chmodSync, mkdirSync, readlinkSync, rmSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createAdaptorServer } from '@hono/node-server'
import type { Hono } from 'hono'
import { VISITOR_LINK, sockOf } from './paths.ts'
import type { AirlockEvent, EventInput, EventKind, EventDataByKind, ServiceName } from './events.ts'

export class ServiceDown extends Error {
  service: string
  constructor(service: string, why: string) {
    super(`${service} did not answer: ${why}`)
    this.service = service
  }
}

export interface CallOpts {
  /** default 5 s */
  timeoutMs?: number
  headers?: Record<string, string>
  /** services this request's path is cut from (room 9): a call to one of them fails as if unreachable */
  cut?: readonly string[]
  /** a socket path other than the service's own */
  socket?: string
}

export interface Reply<T> { status: number; body: T; headers?: http.IncomingHttpHeaders }

/** One JSON request to a service over its socket. Throws ServiceDown when it does not answer. */
export function call<T = any>(service: string, method: string, path: string, body?: unknown, opts: CallOpts = {}): Promise<Reply<T>> {
  if (opts.cut?.includes(service)) return Promise.reject(new ServiceDown(service, 'path cut'))
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
    const req = http.request(
      {
        socketPath: opts.socket ?? sockOf(service),
        method,
        path,
        headers: { ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}), ...opts.headers },
        timeout: opts.timeoutMs ?? 5000,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let parsed: unknown = text
          try { parsed = text ? JSON.parse(text) : null } catch { /* leave as text */ }
          resolve({ status: res.statusCode ?? 0, body: parsed as T, headers: res.headers })
        })
        res.on('error', (e) => reject(new ServiceDown(service, e.message)))
      },
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', (e) => reject(new ServiceDown(service, e.message)))
    if (payload) req.write(payload)
    req.end()
  })
}

/** Serve a Hono app on a Unix socket (owner-only), replacing a stale socket file. */
export function serveUnix(app: Hono<any>, path: string): Promise<http.Server> {
  mkdirSync(dirname(path), { recursive: true })
  rmSync(path, { force: true })
  const server = createAdaptorServer({ fetch: app.fetch }) as http.Server
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, () => {
      chmodSync(path, 0o600)
      resolve(server)
    })
  })
}

/** Point $AIRLOCK_RUN/visitor.sock at visitor/visitor.sock, replacing whatever stands there. */
export function linkVisitor(): void {
  const target = join('visitor', 'visitor.sock')
  try { if (readlinkSync(VISITOR_LINK) === target) return } catch { /* missing, or not a link */ }
  rmSync(VISITOR_LINK, { force: true })
  mkdirSync(dirname(VISITOR_LINK), { recursive: true })
  symlinkSync(target, VISITOR_LINK)
}

/** Start a service: serve, log one line, close cleanly on SIGTERM / SIGINT. */
export async function startService(name: string, app: Hono<any>, path = sockOf(name)): Promise<http.Server> {
  const server = await serveUnix(app, path)
  const stop = () => { server.close(); rmSync(path, { force: true }); process.exit(0) }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  console.log(`[${name}] listening on ${path}`)
  return server
}

/** Write one event to the ledger. Throws ServiceDown if the ledger does not take it. */
export async function emit<K extends EventKind>(by: ServiceName, kind: K, ctx: { session: string | null; room: string | null; agent: string | null }, data: EventDataByKind[K]): Promise<AirlockEvent<K>> {
  const input: EventInput<K> = { v: 1, session: ctx.session, room: ctx.room, kind, by, agent: ctx.agent, data }
  const r = await call<AirlockEvent<K>>('ledger', 'POST', '/events', input)
  if (r.status !== 200) throw new ServiceDown('ledger', `status ${r.status}`)
  return r.body
}

/** Read a Server-Sent Events stream of JSON events from a service. Returns a close function. */
export function subscribe(service: string, path: string, onEvent: (e: any) => void, opts: { socket?: string; headers?: Record<string, string>; onEnd?: (err?: Error) => void } = {}): () => void {
  let buf = ''
  const req = http.request({ socketPath: opts.socket ?? sockOf(service), method: 'GET', path, headers: { accept: 'text/event-stream', ...opts.headers } }, (res) => {
    res.setEncoding('utf8')
    res.on('data', (chunk: string) => {
      buf += chunk
      let i: number
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i)
        buf = buf.slice(i + 2)
        const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n')
        if (data) { try { onEvent(JSON.parse(data)) } catch { /* not JSON: ignore */ } }
      }
    })
    res.on('end', () => opts.onEnd?.())
    res.on('error', (e) => opts.onEnd?.(e))
  })
  req.on('error', (e) => opts.onEnd?.(e))
  req.end()
  return () => req.destroy()
}

export const nowS = (): number => Math.floor(Date.now() / 1000)
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
