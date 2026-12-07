/**
 * trust: the Trust Authority. Issues grants (signed, one command, one use, 30 seconds), answers the
 * executor's "is this grant still good?", and keeps the revocation list. It never talks to an agent.
 */
import { Hono } from 'hono'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { KEYS, STATE } from '../lib/paths.ts'
import { loadPrivate, signDoc, type Grant } from '../lib/sign.ts'
import { call, emit, nowS, ServiceDown, startService } from '../lib/sock.ts'
import { hexId, loadJson, saveJson } from '../lib/store.ts'
import type { RefusalCode } from '../lib/refusals.ts'

export const GRANT_TTL = Number(process.env.AIRLOCK_GRANT_TTL ?? 30)

interface Issued { agent: string; session: string; room: string | null; cmd_sha256: string; target: string; iat: number; exp: number; checked: boolean; revoked: boolean }
const FILE = join(STATE, 'trust', 'trust.json')
const db = loadJson<{ grants: Record<string, Issued> }>(FILE, { grants: {} })
function save() {
  const cutoff = nowS() - 3600
  for (const [id, g] of Object.entries(db.grants)) if (g.exp < cutoff) delete db.grants[id]
  saveJson(FILE, db)
}

/** The agent's standing, from the registry. ServiceDown when the registry does not answer. */
async function agentStatus(agent: string): Promise<'active' | 'suspended' | 'unknown'> {
  const r = await call('registry', 'GET', `/agents/${encodeURIComponent(agent)}`)
  if (r.status === 404) return 'unknown'
  if (r.status !== 200) throw new ServiceDown('registry', `status ${r.status}`)
  return r.body.status === 'active' ? 'active' : 'suspended'
}

const refuse = (code: RefusalCode, text: string, status = 403) => ({ body: { ok: false, code, text }, status })

let key: ReturnType<typeof loadPrivate> | null = null
const app = new Hono()

/** Issue a grant: { agent, owner, session, room, cmd_sha256, target } — called by authz after it allows. */
app.post('/grants', async (c) => {
  const b = await c.req.json().catch(() => null)
  if (!b || typeof b.agent !== 'string' || typeof b.session !== 'string' || !/^[0-9a-f]{64}$/.test(b.cmd_sha256 ?? '') || typeof b.target !== 'string')
    return c.json({ error: 'agent, session, cmd_sha256, target' }, 400)
  const ctx = { session: b.session, room: b.room ?? null, agent: b.agent }
  let status
  try { status = await agentStatus(b.agent) } catch { return c.json({ ok: false, code: 'service-down', text: 'the registry did not answer' }, 503) }
  if (status !== 'active') {
    const code: RefusalCode = status === 'unknown' ? 'unknown-agent' : 'agent-suspended'
    await emit('trust', 'grant', ctx, { action: 'refused', grant: '', cmd_sha256: b.cmd_sha256, target: b.target, iat: null, exp: null, code, text: `no grant: agent is ${status}` })
    return c.json({ ok: false, code, text: `no grant: agent is ${status}` }, 403)
  }
  const iat = nowS()
  const g: Grant = { v: 1, grant: hexId('gr_', 8), agent: b.agent, owner: String(b.owner ?? ''), session: b.session, cmd_sha256: b.cmd_sha256, target: b.target, iat, exp: iat + GRANT_TTL, uses: 1, nonce: randomBytes(16).toString('hex') }
  key ??= loadPrivate(join(KEYS, 'trust.key'))
  const signed = signDoc(g, key)
  db.grants[g.grant] = { agent: g.agent, session: g.session, room: ctx.room, cmd_sha256: g.cmd_sha256, target: g.target, iat, exp: g.exp, checked: false, revoked: false }
  save()
  await emit('trust', 'grant', ctx, { action: 'issued', grant: g.grant, cmd_sha256: g.cmd_sha256, target: g.target, iat, exp: g.exp, code: null, text: null })
  return c.json({ ok: true, grant: signed, id: g.grant, exp: g.exp })
})

/** Grants whose check is waiting on the registry. */
const checking = new Set<string>()

/** The executor's check 5: { grant, agent } → still valid? Marks the grant spent here as well. */
app.post('/check', async (c) => {
  const b = await c.req.json().catch(() => null)
  const g = b && db.grants[b.grant]
  const ctx = { session: g?.session ?? null, room: g?.room ?? null, agent: g?.agent ?? null }
  const answer = async (r: { body: any; status: number }) => {
    if (g) await emit('trust', 'grant', ctx, { action: r.body.ok ? 'checked' : 'refused', grant: b.grant, cmd_sha256: g.cmd_sha256, target: g.target, iat: g.iat, exp: g.exp, code: r.body.code ?? null, text: r.body.text ?? null })
    return c.json(r.body, r.status as 200)
  }
  if (!g || g.agent !== b.agent) return answer(refuse('grant-unsigned', 'trust never issued this grant to this agent'))
  if (g.revoked) return answer(refuse('grant-revoked', 'this grant was revoked'))
  if (nowS() > g.exp) return answer(refuse('grant-expired', 'this grant is past its expiry'))
  if (g.checked || checking.has(b.grant)) return answer(refuse('grant-used', 'this grant was already spent'))
  // held while the registry is asked, so a second check of the same grant cannot pass alongside this one;
  // revoke still sees it as live, and what happened during the wait is read again afterwards
  checking.add(b.grant)
  let status
  try { status = await agentStatus(g.agent) } catch { checking.delete(b.grant); return answer(refuse('service-down', 'the registry did not answer', 503)) }
  checking.delete(b.grant)
  if (g.revoked) return answer(refuse('grant-revoked', 'this grant was revoked while it was being checked'))
  if (nowS() > g.exp) return answer(refuse('grant-expired', 'this grant expired while it was being checked'))
  if (status !== 'active') return answer(refuse('agent-suspended', `the agent is ${status}`))
  g.checked = true
  save()
  return answer({ body: { ok: true }, status: 200 })
})

/** Revoke: { agent } (every live grant of that agent, fleet-wide) or { grant }. Body may carry by and reason. */
app.post('/revoke', async (c) => {
  const b = await c.req.json().catch(() => ({}))
  const now = nowS()
  let n = 0
  for (const [id, g] of Object.entries(db.grants)) {
    // a spent grant has nothing left to revoke; an expired one is dead already
    if (g.revoked || g.checked || g.exp < now) continue
    if ((b.agent && g.agent === b.agent) || (b.grant && id === b.grant)) {
      g.revoked = true
      n++
      await emit('trust', 'grant', { session: g.session, room: g.room, agent: g.agent }, { action: 'revoked', grant: id, cmd_sha256: g.cmd_sha256, target: g.target, iat: g.iat, exp: g.exp, code: 'grant-revoked', text: String(b.reason ?? 'revoked') })
    }
  }
  save()
  return c.json({ ok: true, revoked: n })
})

app.get('/health', (c) => c.json({ ok: true, ttl: GRANT_TTL }))

if (import.meta.main) await startService('trust', app)
