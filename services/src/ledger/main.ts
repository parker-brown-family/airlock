/**
 * ledger: append-only JSONL, a sha256 hash chain, and Server-Sent Events fan-out filtered by session.
 * Every service writes here (POST /events); nothing is ever rewritten.
 */
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { GENESIS, hashOf, verifyChain } from '../lib/chain.ts'
import { EVENT_KINDS, SERVICES, type AirlockEvent, type EventInput } from '../lib/events.ts'
import { LEDGER_DIR } from '../lib/paths.ts'
import { startService } from '../lib/sock.ts'

const FILE = join(LEDGER_DIR, 'events.jsonl')
const RING = 20000

mkdirSync(LEDGER_DIR, { recursive: true })
const readLines = () => (existsSync(FILE) ? readFileSync(FILE, 'utf8').split('\n').filter(Boolean) : [])
const recent: AirlockEvent[] = readLines().slice(-RING).map((l) => JSON.parse(l))
let last = recent.at(-1)
let seq = last?.seq ?? 0
let prev = last?.hash ?? GENESIS

type Sub = (e: AirlockEvent) => void
const subs = new Set<Sub>()

function wanted(e: AirlockEvent, sessions: string[]): boolean {
  return sessions.length === 0 || (e.session !== null && sessions.includes(e.session))
}

const app = new Hono()

app.post('/events', async (c) => {
  const x = (await c.req.json().catch(() => null)) as EventInput | null
  if (!x || x.v !== 1 || !EVENT_KINDS.includes(x.kind) || !SERVICES.includes(x.by) || typeof x.data !== 'object' || x.data === null)
    return c.json({ error: 'not an event' }, 400)
  const base = { v: 1 as const, seq: ++seq, t: new Date().toISOString(), session: x.session ?? null, room: x.room ?? null, kind: x.kind, by: x.by, agent: x.agent ?? null, data: x.data, prev }
  const e = { ...base, hash: hashOf(base) } as AirlockEvent
  appendFileSync(FILE, JSON.stringify(e) + '\n')
  prev = e.hash
  recent.push(e)
  if (recent.length > RING) recent.shift()
  for (const s of subs) s(e)
  return c.json(e)
})

/** JSON list, for tests and the stage's first paint: ?session=…&since=… */
app.get('/events/list', (c) => {
  const sessions = c.req.queries('session') ?? []
  const since = Number(c.req.query('since') ?? 0)
  return c.json(recent.filter((e) => e.seq > since && wanted(e, sessions)))
})

/** SSE: ?session=… (repeatable; none means every session, for trusted services only) &since=… */
app.get('/events', (c) => {
  const sessions = c.req.queries('session') ?? []
  const since = Number(c.req.query('since') ?? c.req.header('last-event-id') ?? seq)
  return streamSSE(c, async (stream) => {
    const queue: AirlockEvent[] = recent.filter((e) => e.seq > since && wanted(e, sessions))
    let wake: (() => void) | null = null
    const sub: Sub = (e) => { if (wanted(e, sessions)) { queue.push(e); wake?.() } }
    subs.add(sub)
    let open = true
    stream.onAbort(() => { open = false; subs.delete(sub); wake?.() })
    const beat = setInterval(() => wake?.(), 15000)
    try {
      while (open) {
        while (queue.length) {
          const e = queue.shift()!
          await stream.writeSSE({ id: String(e.seq), event: e.kind, data: JSON.stringify(e) })
        }
        await new Promise<void>((r) => { wake = r })
        wake = null
        if (open && !queue.length) await stream.write(': beat\n\n')
      }
    } finally {
      clearInterval(beat)
      subs.delete(sub)
    }
  })
})

app.get('/verify', (c) => c.json(verifyChain(readLines())))
app.get('/health', (c) => c.json({ ok: true, seq }))

if (import.meta.main) await startService('ledger', app)
