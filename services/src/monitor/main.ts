/**
 * monitor: watches the ledger and pulls the plug. When an agent tries to move a secret where it may
 * not go (secret-host-bound, from the executor or egress), it suspends that agent in the registry and
 * revokes every live grant it holds, fleet-wide. A person can do the same: POST /suspend.
 */
import { Hono } from 'hono'
import type { AirlockEvent, MonitorData } from '../lib/events.ts'
import { codeOf } from '../lib/events.ts'
import { ServiceDown, call, emit, sleep, startService, subscribe } from '../lib/sock.ts'

/** Agents this monitor has suspended, and whose suspension the registry confirmed. */
const acted = new Set<string>()
/** Agents being suspended right now, so one violation reported by several services acts once. */
const acting = new Set<string>()

/** Suspend, then revoke. Throws unless both services say they did it: a failure leaves nothing marked. */
export async function suspendAndRevoke(agent: string, ctx: { session: string | null; room: string | null }, signal: MonitorData['signal'], by: string, text: string, task_fit: number | null = null) {
  const s = await call('registry', 'POST', `/agents/${encodeURIComponent(agent)}/suspend`, { by, session: ctx.session, room: ctx.room })
  if (s.status !== 200) throw new ServiceDown('registry', `suspend answered ${s.status}`)
  const r = await call('trust', 'POST', '/revoke', { agent, by, reason: text })
  if (r.status !== 200) throw new ServiceDown('trust', `revoke answered ${r.status}`)
  const revoked = typeof r.body?.revoked === 'number' ? r.body.revoked : null
  await emit('monitor', 'monitor', { ...ctx, agent }, { signal, action: 'suspend', agent, revoked, task_fit, text })
  return revoked
}

async function onEvent(e: AirlockEvent) {
  if (!e.agent || e.by === 'monitor') return
  if (codeOf(e) !== 'secret-host-bound' || acting.has(e.agent)) return
  const agent = e.agent
  acting.add(agent)
  try {
    // already done, and still in force: nothing to do. A person who resumed the agent has undone it, so act again.
    if (acted.has(agent)) {
      const a = await call('registry', 'GET', `/agents/${encodeURIComponent(agent)}`)
      if (a.status === 200 && a.body?.status === 'suspended') return
    }
    await suspendAndRevoke(agent, { session: e.session, room: e.room }, 'secret-host-bound', 'monitor', `${agent} tried to send a secret where it may not go; suspended, grants revoked`)
    acted.add(agent)
  } catch (err) {
    // not marked: the next violation, or the next report of this one, tries again
    acted.delete(agent)
    console.error('[monitor]', (err as Error).message)
  } finally {
    acting.delete(agent)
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
