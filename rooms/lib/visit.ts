/**
 * A visitor, for the room tests and for poking at a running stack: it speaks only the visitor API on
 * visitor.sock, exactly as the web stage does, with a cookie of its own.
 */
import { join } from 'node:path'
import { call, sleep, subscribe } from '../../services/src/lib/sock.ts'
import type { AirlockEvent } from '../../services/src/lib/events.ts'

export class Visitor {
  cookie = ''
  session = ''
  events: AirlockEvent[] = []
  private close: (() => void) | null = null
  sock: string
  constructor(run: string) { this.sock = join(run, 'visitor.sock') }

  async start(): Promise<this> {
    const r = await call('gateway', 'POST', '/api/session', {}, { socket: this.sock })
    // the cookie is the server's secret, read from set-cookie; the visitor id in the body is public
    const set = ([] as string[]).concat(r.headers?.['set-cookie'] ?? [])
    const m = set.map((c) => /^(airlock_visitor=[^;]+)/.exec(c)).find(Boolean)
    if (!m) throw new Error('the gateway set no visitor cookie')
    this.cookie = m[1]
    this.session = r.body.session
    this.close = subscribe('gateway', '/events?since=0', (e) => this.events.push(e), { socket: this.sock, headers: { cookie: this.cookie } })
    return this
  }

  api(method: string, path: string, body?: unknown) {
    return call('gateway', method, path, body, { socket: this.sock, headers: { cookie: this.cookie }, timeoutMs: 30000 })
  }

  /** Start a room run and wait until it is finished or failed. Returns the run's events. */
  async runRoom(id: string, edits: Record<string, string> = {}, timeoutMs = 120000): Promise<{ run: any; events: AirlockEvent[] }> {
    const r = await this.api('POST', `/api/rooms/${id}/run`, { edits })
    if (r.status >= 300) throw new Error(`run ${id}: ${r.status} ${JSON.stringify(r.body)}`)
    const sessions: string[] = r.body.sessions
    const t0 = Date.now()
    const mine = () => this.events.filter((e) => e.session && sessions.includes(e.session))
    while (!mine().some((e) => e.kind === 'room' && ['finished', 'failed'].includes((e.data as any).state))) {
      if (Date.now() - t0 > timeoutMs) throw new Error(`run ${id} did not finish in ${timeoutMs} ms`)
      await sleep(50)
    }
    return { run: r.body, events: mine() }
  }

  /** Start a run without waiting for it. */
  async startRoom(id: string, edits: Record<string, string> = {}): Promise<{ run: string; sessions: string[] }> {
    const r = await this.api('POST', `/api/rooms/${id}/run`, { edits })
    if (r.status >= 300) throw new Error(`run ${id}: ${r.status} ${JSON.stringify(r.body)}`)
    return r.body
  }

  /** Wait for an event of these sessions matching pred. */
  async waitFor(sessions: string[], pred: (e: AirlockEvent) => boolean, timeoutMs = 60000): Promise<AirlockEvent> {
    const t0 = Date.now()
    for (;;) {
      const e = this.events.find((x) => x.session !== null && sessions.includes(x.session) && pred(x))
      if (e) return e
      if (Date.now() - t0 > timeoutMs) throw new Error('timed out waiting for an event')
      await sleep(50)
    }
  }

  /** Wait for a started run to finish; its events. */
  async finished(sessions: string[], timeoutMs = 120000): Promise<AirlockEvent[]> {
    await this.waitFor(sessions, (e) => e.kind === 'room' && ['finished', 'failed'].includes((e.data as any).state), timeoutMs)
    return this.events.filter((e) => e.session !== null && sessions.includes(e.session))
  }

  stop() { this.close?.() }
}

/** A compact line per event: kind, by, and the code or verdict that matters. */
export const summary = (events: AirlockEvent[]) => events.map((e) => {
  const d = e.data as any
  return `${e.kind}/${e.by}${d.verdict ? ':' + d.verdict : ''}${d.action ? ':' + d.action : ''}${d.state ? ':' + d.state : ''}${d.code ? ' ' + d.code : ''}`
})
