/**
 * registry: every agent's own name (ag_ + 6 hex), its owner, its status and its profile; and every
 * session (one agent, one task, one owner, the policy version it began under).
 */
import { Hono } from 'hono'
import { join } from 'node:path'
import { STATE } from '../lib/paths.ts'
import { emit, startService } from '../lib/sock.ts'
import { hexId, loadJson, saveJson } from '../lib/store.ts'

export interface Agent { id: string; owner: string; status: 'active' | 'suspended'; profile: string | null; created: string }
export interface Session { id: string; agent: string; owner: string; task: string; room: string | null; profile: string | null; policy_version: string | null; started: string }

const FILE = join(STATE, 'registry', 'registry.json')
const db = loadJson<{ agents: Record<string, Agent>; sessions: Record<string, Session> }>(FILE, { agents: {}, sessions: {} })
const save = () => saveJson(FILE, db)

const ID = /^(ag|se)_[0-9a-f]{6,32}$/
const ctxOf = (b: any, agent: string | null) => ({ session: typeof b?.session === 'string' ? b.session : null, room: typeof b?.room === 'string' ? b.room : null, agent })

const app = new Hono()

/** Register an agent. Body: { owner, profile?, session?, room?, by? } — session and room only label the event. */
app.post('/agents', async (c) => {
  const b = await c.req.json().catch(() => null)
  if (!b || typeof b.owner !== 'string' || !b.owner) return c.json({ error: 'owner' }, 400)
  let id = hexId('ag_')
  while (db.agents[id]) id = hexId('ag_')
  const a: Agent = { id, owner: b.owner, status: 'active', profile: typeof b.profile === 'string' ? b.profile : null, created: new Date().toISOString() }
  db.agents[id] = a
  save()
  await emit('registry', 'identity', ctxOf(b, id), { action: 'registered', owner: a.owner, status: a.status, profile: a.profile, policy_version: null, by: String(b.by ?? 'gateway'), code: null })
  return c.json(a)
})

app.get('/agents/:id', (c) => {
  const a = db.agents[c.req.param('id')]
  return a ? c.json(a) : c.json({ error: 'unknown-agent' }, 404)
})

app.post('/agents/:id/profile', async (c) => {
  const a = db.agents[c.req.param('id')]
  if (!a) return c.json({ error: 'unknown-agent' }, 404)
  const b = await c.req.json().catch(() => ({}))
  a.profile = typeof b.profile === 'string' ? b.profile : null
  save()
  await emit('registry', 'identity', ctxOf(b, a.id), { action: 'profile-attached', owner: a.owner, status: a.status, profile: a.profile, policy_version: null, by: String(b.by ?? 'gateway'), code: null })
  return c.json(a)
})

for (const [verb, status] of [['suspend', 'suspended'], ['resume', 'active']] as const) {
  app.post(`/agents/:id/${verb}`, async (c) => {
    const a = db.agents[c.req.param('id')]
    if (!a) return c.json({ error: 'unknown-agent' }, 404)
    const b = await c.req.json().catch(() => ({}))
    a.status = status
    save()
    await emit('registry', 'identity', ctxOf(b, a.id), { action: verb === 'suspend' ? 'suspended' : 'resumed', owner: a.owner, status: a.status, profile: a.profile, policy_version: null, by: String(b.by ?? 'monitor'), code: null })
    return c.json(a)
  })
}

/** Begin a session. Body: { id?, agent, task, room, profile, policy_version } (authz calls this). */
app.post('/sessions', async (c) => {
  const b = await c.req.json().catch(() => null)
  const a = b && db.agents[b.agent]
  if (!a) return c.json({ error: 'unknown-agent' }, 404)
  const id = typeof b.id === 'string' && ID.test(b.id) && b.id.startsWith('se_') && !db.sessions[b.id] ? b.id : hexId('se_', 8)
  const s: Session = { id, agent: a.id, owner: a.owner, task: String(b.task ?? '').slice(0, 2000), room: typeof b.room === 'string' ? b.room : null, profile: a.profile, policy_version: typeof b.policy_version === 'string' ? b.policy_version : null, started: new Date().toISOString() }
  db.sessions[id] = s
  save()
  await emit('registry', 'identity', { session: id, room: s.room, agent: a.id }, { action: 'session-started', owner: a.owner, status: a.status, profile: s.profile, policy_version: s.policy_version, by: 'authz', code: null })
  return c.json(s)
})

app.get('/sessions/:id', (c) => {
  const s = db.sessions[c.req.param('id')]
  return s ? c.json(s) : c.json({ error: 'unknown-session' }, 404)
})

app.get('/health', (c) => c.json({ ok: true }))

if (import.meta.main) await startService('registry', app)
