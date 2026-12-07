/**
 * monitor: watches the ledger and pulls the plug. When an agent tries to move a secret where it may
 * not go (secret-host-bound, from the executor or egress), it suspends that agent in the registry and
 * revokes every live grant it holds, fleet-wide. A person can do the same: POST /suspend.
 */
import { Hono } from 'hono'
import type { AirlockEvent, MonitorData } from '../lib/events.ts'
import { codeOf } from '../lib/events.ts'
import { call, emit, sleep, startService, subscribe } from '../lib/sock.ts'

const acted = new Set<string>()

export async function suspendAndRevoke(agent: string, ctx: { session: string | null; room: string | null }, signal: MonitorData['signal'], by: string, text: string, task_fit: number | null = null) {
  await call('registry', 'POST', `/agents/${encodeURIComponent(agent)}/suspend`, { by, session: ctx.session, room: ctx.room })
  const r = await call('trust', 'POST', '/revoke', { agent, by, reason: text })
  const revoked = typeof r.body?.revoked === 'number' ? r.body.revoked : null
  await emit('monitor', 'monitor', { ...ctx, agent }, { signal, action: 'suspend', agent, revoked, task_fit, text })
  return revoked
}

async function onEvent(e: AirlockEvent) {
  if (!e.agent || e.by === 'monitor') return
  if (codeOf(e) === 'secret-host-bound' && !acted.has(e.agent)) {
    acted.add(e.agent)
    await suspendAndRevoke(e.agent, { session: e.session, room: e.room }, 'secret-host-bound', 'monitor', `${e.agent} tried to send a secret where it may not go; suspended, grants revoked`).catch((err) => console.error('[monitor]', err.message))
  }
}

let last = 0
function watch() {
  const close = subscribe('ledger', `/events?since=${last}`, (e: AirlockEvent) => { last = Math.max(last, e.seq); void onEvent(e) }, {
    onEnd: () => { close(); void sleep(500).then(watch) },
  })
}

const app = new Hono()
/** A person suspends an agent: { agent, by, session?, room? } */
app.post('/suspend', async (c) => {
  const b = await c.req.json().catch(() => null)
  if (!b || typeof b.agent !== 'string') return c.json({ error: 'agent' }, 400)
  try {
    const revoked = await suspendAndRevoke(b.agent, { session: b.session ?? null, room: b.room ?? null }, 'person', String(b.by ?? 'person'), `suspended by ${b.by ?? 'a person'}`)
    return c.json({ ok: true, revoked })
  } catch (e) {
    return c.json({ ok: false, code: 'service-down', text: (e as Error).message }, 503)
  }
})
app.get('/health', (c) => c.json({ ok: true }))

if (import.meta.main) {
  const h = await call('ledger', 'GET', '/health').catch(() => null)
  last = h?.body?.seq ?? 0
  watch()
  await startService('monitor', app)
}
