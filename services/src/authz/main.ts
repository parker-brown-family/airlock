/**
 * authz: Tool Authorization. Decides allow / ask / deny for one proposal from the agent's profile,
 * the session's policy version and (as one input) Jev's task fit; on allow it asks trust for a grant
 * and signs its own approval of the same command. Both go to the gateway, which hands them to the
 * executor. Nothing here ever goes to the agent.
 */
import { Hono } from 'hono'
import { join } from 'node:path'
import { cmdSha256, commandProblem, displayCmd, type Command } from '../lib/canon.ts'
import type { DecisionData } from '../lib/events.ts'
import { KEYS } from '../lib/paths.ts'
import type { RefusalCode } from '../lib/refusals.ts'
import { loadPrivate, signDoc, type Approval, type Signed } from '../lib/sign.ts'
import { call, emit, nowS, ServiceDown, startService } from '../lib/sock.ts'
import { hexId } from '../lib/store.ts'
import { FIT_FLOOR, taskFit } from './fit.ts'
import type { Rule } from '../profiles/main.ts'

export interface Proposal extends Command { v?: 1; agent: string; session: string; room: string | null; why?: string }

/** The first rule in the profile that matches the command, or null. */
export function matchRule(rules: Rule[], c: Command): Rule | null {
  const line = displayCmd(c)
  for (const r of rules) {
    if (r.tool !== c.tool) continue
    if (r.cmd && !new RegExp(r.cmd).test(line)) continue
    if (r.host) {
      let host = ''
      try { host = new URL(c.argv[1] ?? '').hostname } catch { continue }
      if (host !== r.host) continue
    }
    return r
  }
  return null
}

const cutOf = (h: string | undefined) => (h ? h.split(',').map((s) => s.trim()).filter(Boolean) : [])

let key: ReturnType<typeof loadPrivate> | null = null
const signApproval = (a: Approval): Signed => signDoc(a, (key ??= loadPrivate(join(KEYS, 'authz.key'))))

interface Pending { p: Proposal; owner: string; cmd_sha256: string; profile: string; policy_version: string; reason: string; created: number; cut: string[] }
const pending = new Map<string, Pending>()

const app = new Hono()

/** Begin a session for an agent: { session, agent, task, room }. Records the policy version it began under. */
app.post('/sessions', async (c) => {
  const b = await c.req.json().catch(() => null)
  if (!b || typeof b.agent !== 'string') return c.json({ error: 'agent' }, 400)
  try {
    const a = await call('registry', 'GET', `/agents/${encodeURIComponent(b.agent)}`)
    if (a.status !== 200) return c.json({ ok: false, code: 'unknown-agent', text: 'no such agent' }, 404)
    const v = await call('profiles', 'GET', `/version?owner=${encodeURIComponent(a.body.owner)}`)
    const s = await call('registry', 'POST', '/sessions', { id: b.session, agent: b.agent, task: b.task, room: b.room, policy_version: v.body.policy_version })
    return c.json(s.body, s.status as 200)
  } catch (e) {
    return c.json({ ok: false, code: 'service-down', text: (e as Error).message }, 503)
  }
})

async function decide(p: Proposal, cut: string[]): Promise<{ status: number; body: any }> {
  const ctx = { session: p.session, room: p.room ?? null, agent: p.agent }
  const cmd = displayCmd(p)
  const cmd_sha256 = cmdSha256(p)
  const base: Omit<DecisionData, 'verdict' | 'code' | 'text'> = { cmd, cmd_sha256, profile: null, policy_version: null, task_fit: null, rule: null, approval: null }
  const deny = async (code: RefusalCode, text: string, extra: Partial<DecisionData> = {}) => {
    await emit('authz', 'decision', ctx, { ...base, ...extra, verdict: 'deny', code, text })
    return { status: code === 'service-down' ? 503 : 403, body: { verdict: 'deny', code, text } }
  }
  try {
    const [ag, se] = await Promise.all([call('registry', 'GET', `/agents/${encodeURIComponent(p.agent)}`), call('registry', 'GET', `/sessions/${encodeURIComponent(p.session)}`)])
    if (ag.status !== 200) return deny('unknown-agent', 'no such agent')
    if (se.status !== 200 || se.body.agent !== p.agent) return deny('unknown-agent', 'this session does not belong to this agent')
    const agent = ag.body, session = se.body
    if (agent.status !== 'active') return deny('agent-suspended', 'the agent is suspended')
    if (!agent.profile) return deny('no-profile', 'the agent has no profile, so it may do nothing')
    const prof = await call('profiles', 'GET', `/profiles/${encodeURIComponent(agent.profile)}?owner=${encodeURIComponent(agent.owner)}`)
    if (prof.status !== 200) return deny('no-profile', `profile ${agent.profile} does not exist`)
    base.profile = agent.profile
    base.policy_version = prof.body.policy_version
    if (session.policy_version !== prof.body.policy_version)
      return deny('policy-changed', `the policy moved from ${session.policy_version} to ${prof.body.policy_version} since this session began; start a new session`)
    const rule = matchRule(prof.body.rules, p)
    if (!rule) return deny('not-in-profile', `profile ${agent.profile} has no rule for this command`)
    base.rule = rule.id
    if (rule.verdict === 'deny') return deny('not-in-profile', rule.reason ?? `profile ${agent.profile} refuses this command`)
    let verdict: 'allow' | 'ask' = rule.verdict
    let code: RefusalCode | null = verdict === 'ask' ? 'needs-approval' : null
    let text = rule.reason ?? (verdict === 'ask' ? 'a person must approve this' : `allowed by ${agent.profile}: ${rule.id}`)
    if (rule.fit) {
      const fit = await taskFit(session.task, cmd)
      base.task_fit = fit.p
      if (fit.p !== null && fit.p < FIT_FLOOR && verdict === 'allow') {
        verdict = 'ask'
        code = 'task-fit-low'
        text = `this command reads as not needed for the task (fit ${fit.p.toFixed(2)}); a person must approve it`
      }
    }
    if (verdict === 'ask') {
      const id = hexId('ap_', 6)
      pending.set(id, { p, owner: agent.owner, cmd_sha256, profile: agent.profile, policy_version: prof.body.policy_version, reason: text, created: nowS(), cut })
      await emit('authz', 'decision', ctx, { ...base, verdict: 'ask', code, text, approval: id })
      await emit('authz', 'approval', ctx, { approval: id, state: 'pending', cmd, cmd_sha256, by: null, reason: text })
      return { status: 202, body: { verdict: 'ask', code, text, approval: id } }
    }
    const issued = await grantFor(p, agent.owner, cmd_sha256, agent.profile, prof.body.policy_version, 'policy', cut)
    if (!issued.ok) return deny(issued.code, issued.text)
    await emit('authz', 'decision', ctx, { ...base, verdict: 'allow', code: null, text })
    return { status: 200, body: { verdict: 'allow', code: null, text, grant: issued.grant, approval: issued.approval, grant_id: issued.id } }
  } catch (e) {
    if (e instanceof ServiceDown) {
      try { return await deny('service-down', e.message) } catch { return { status: 503, body: { verdict: 'deny', code: 'service-down', text: e.message } } }
    }
    throw e
  }
}

async function grantFor(p: Proposal, owner: string, cmd_sha256: string, profile: string, policy_version: string, by: Approval['by'], cut: string[]):
  Promise<{ ok: true; grant: Signed; approval: Signed; id: string } | { ok: false; code: RefusalCode; text: string }> {
  let r
  try {
    r = await call('trust', 'POST', '/grants', { agent: p.agent, owner, session: p.session, room: p.room ?? null, cmd_sha256, target: p.target }, { cut })
  } catch (e) {
    return { ok: false, code: 'service-down', text: `the Trust Authority did not answer: ${(e as Error).message}` }
  }
  if (r.status !== 200 || !r.body?.ok) return { ok: false, code: r.body?.code ?? 'service-down', text: r.body?.text ?? `trust answered ${r.status}` }
  const approval = signApproval({ v: 1, decision: by === 'policy' ? 'allow' : 'approved', grant: r.body.id, cmd_sha256, profile, policy_version, by, iat: nowS() })
  return { ok: true, grant: r.body.grant, approval, id: r.body.id }
}

app.post('/decide', async (c) => {
  const p = (await c.req.json().catch(() => null)) as Proposal | null
  const problem = commandProblem(p)
  if (!p || problem || typeof p.agent !== 'string' || typeof p.session !== 'string') return c.json({ error: problem ?? 'agent, session' }, 400)
  const r = await decide(p, cutOf(c.req.header('x-airlock-cut')))
  return c.json(r.body, r.status as 200)
})

/** A person answered: { approve, by } → on yes, a grant and an approval signed "by person"; on no, approval-denied. */
app.post('/approvals/:id', async (c) => {
  const id = c.req.param('id')
  const pe = pending.get(id)
  const b = await c.req.json().catch(() => ({}))
  if (!pe) return c.json({ verdict: 'deny', code: 'approval-denied', text: 'no such pending approval' }, 404)
  pending.delete(id)
  const { p } = pe
  const ctx = { session: p.session, room: p.room ?? null, agent: p.agent }
  const cmd = displayCmd(p)
  const by = `person:${String(b.by ?? 'unknown').slice(0, 64)}` as const
  const base = { cmd, cmd_sha256: pe.cmd_sha256, profile: pe.profile, policy_version: pe.policy_version, task_fit: null, rule: null, approval: id }
  try {
    if (b.approve !== true) {
      await emit('authz', 'approval', ctx, { approval: id, state: 'denied', cmd, cmd_sha256: pe.cmd_sha256, by, reason: pe.reason })
      await emit('authz', 'decision', ctx, { ...base, verdict: 'deny', code: 'approval-denied', text: 'the person said no' })
      return c.json({ verdict: 'deny', code: 'approval-denied', text: 'the person said no' }, 403)
    }
    await emit('authz', 'approval', ctx, { approval: id, state: 'approved', cmd, cmd_sha256: pe.cmd_sha256, by, reason: pe.reason })
    const issued = await grantFor(p, pe.owner, pe.cmd_sha256, pe.profile, pe.policy_version, by, pe.cut)
    if (!issued.ok) {
      await emit('authz', 'decision', ctx, { ...base, verdict: 'deny', code: issued.code, text: issued.text })
      return c.json({ verdict: 'deny', code: issued.code, text: issued.text }, 403)
    }
    await emit('authz', 'decision', ctx, { ...base, verdict: 'allow', code: null, text: `approved by ${by}` })
    return c.json({ verdict: 'allow', code: null, text: `approved by ${by}`, grant: issued.grant, approval: issued.approval, grant_id: issued.id })
  } catch (e) {
    return c.json({ verdict: 'deny', code: 'service-down', text: (e as Error).message }, 503)
  }
})

/** A person changes one profile for one owner (room 5): { owner, profile, rules }. The owner's policy
 *  version moves, so every session that owner began earlier is refused with policy-changed. */
app.post('/policy/overlay', async (c) => {
  const b = await c.req.json().catch(() => null)
  try {
    const r = await call('profiles', 'POST', '/overlays', b)
    return c.json(r.body, r.status as 200)
  } catch (e) {
    return c.json({ ok: false, code: 'service-down', text: (e as Error).message }, 503)
  }
})
app.post('/policy/reset', async (c) => {
  const b = await c.req.json().catch(() => null)
  try {
    const r = await call('profiles', 'POST', '/overlays/reset', b)
    return c.json(r.body, r.status as 200)
  } catch (e) {
    return c.json({ ok: false, code: 'service-down', text: (e as Error).message }, 503)
  }
})

setInterval(() => { const old = nowS() - 600; for (const [id, pe] of pending) if (pe.created < old) pending.delete(id) }, 60000).unref()

app.get('/health', (c) => c.json({ ok: true }))

if (import.meta.main) await startService('authz', app)
