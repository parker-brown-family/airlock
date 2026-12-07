/**
 * gateway: the only socket an agent may reach, and the visitor API.
 *
 * It listens on two sockets so the two can never be confused:
 *   gateway.sock  — agents: POST /propose, and the agents service's job queue (GET /agent/next, POST /agent/done)
 *   visitor.sock  — the web stage: the visitor API of protocol.md and the visitor's own event stream
 * An agent container binds only gateway.sock, so no agent can approve its own request or read anyone's events.
 *
 * A proposal goes: registry (is this agent real and active?) → authz (allow / ask / deny; on allow, a grant
 * from trust and authz's own approval) → executor (six checks, then the run). The grant and the approval
 * pass through here to the executor and are never returned to the agent.
 */
import { Hono, type Context } from 'hono'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { streamSSE } from 'hono/streaming'
import { cmdSha256, commandProblem, displayCmd, type Command } from '../lib/canon.ts'
import type { AirlockEvent } from '../lib/events.ts'
import { DISPATCH_KEY, KEYS, sockOf } from '../lib/paths.ts'
import type { RefusalCode } from '../lib/refusals.ts'
import { loadPrivate, signDoc, type Signed } from '../lib/sign.ts'
import type { KeyObject } from 'node:crypto'
import { call, emit, linkVisitor, nowS, ServiceDown, sleep, startService, subscribe } from '../lib/sock.ts'
import { hexId } from '../lib/store.ts'
import { ROOMS } from '../../../rooms/index.ts'
import { poisonProblem } from '../../../rooms/lib/poison.ts'
import type { PersonMove, Reply, RoomDef, WireStep } from '../../../rooms/lib/types.ts'

export const MAX_RUNS = 4
/** Runs waiting for a slot, across all visitors. Past this a run request is refused, not queued. */
export const MAX_QUEUE = Number(process.env.AIRLOCK_MAX_QUEUE ?? 8)
/** Answered runs waiting for a slot back. Past this an answer is refused and its approval stays pending (m3-4). */
export const MAX_RESUME = Number(process.env.AIRLOCK_MAX_RESUME ?? 16)
/** Open /events streams: per visitor, on the whole box, and how long one lives before the browser reconnects (m3-4). */
const SSE_PER_VISITOR = Number(process.env.AIRLOCK_SSE_PER_VISITOR ?? 4)
const SSE_MAX = Number(process.env.AIRLOCK_SSE_MAX ?? 200)
const SSE_LIFETIME_MS = Number(process.env.AIRLOCK_SSE_LIFETIME_MS ?? 30 * 60 * 1000)
/** How long a visitor's cookie opens anything, counted on the server from when it was issued (m3-1). */
const VISITOR_TTL_S = Number(process.env.AIRLOCK_VISITOR_TTL_S ?? 86400)
/** Plain-http loopback dev only: the browser would drop a Secure cookie there. Everywhere else it is Secure. */
const COOKIE_INSECURE = process.env.AIRLOCK_COOKIE_INSECURE === '1'
const APPROVAL_WAIT_MS = Number(process.env.AIRLOCK_APPROVAL_WAIT_MS ?? 120000)
const RUN_TIMEOUT_MS = Number(process.env.AIRLOCK_RUN_TIMEOUT_MS ?? 180000)

interface Visitor { id: string; secret: string; session: string; sessions: Set<string>; cut: Set<string>; run: Run | null; last: Record<string, 'finished' | 'failed'>; /** epoch ms; past it the cookie opens nothing */ exp: number; streams: number }
interface Run {
  id: string; visitor: Visitor; room: RoomDef; edits: Record<string, string>
  sessions: string[]; agents: string[]
  state: 'queued' | 'running' | 'finished' | 'failed'
  /** one key per agent, made when the run starts and handed out only inside its job: what proves a
   *  caller on the agent socket is that agent (agent ids are public, in every visitor's events) */
  keys: string[]
  proposals: number; captured: { grant: Signed; approval: Signed } | null
  timer: NodeJS.Timeout | null
  moves: Set<string>
  /** waiting on a person: holds no slot until the answer comes (m2-11) */
  parked: boolean
  /** answered while every slot was taken: its place in the resume line, settled when it gets a slot */
  back: Promise<void> | null
  /** epoch ms when a grant held on the wire is let go; an approval asked meanwhile lapses then (m2-9) */
  holdUntil: number | null
  /** `${agent index}:${code}` for every refusal the gateway returned in this run: what person moves wait on */
  refused: Set<string>
}
interface Job { run: string; room: string; edits: Record<string, string>; agents: string[]; sessions: string[]; keys: string[] }

const visitors = new Map<string, Visitor>()
const runs = new Map<string, Run>()
const bySession = new Map<string, Run>()
let active = 0
const queue: Run[] = []
/** runs a person has answered, waiting for a slot back; they go before new runs */
const resumers: { r: Run; go: () => void }[] = []
const jobs: Job[] = []
const jobWaiters: ((j: Job | null) => void)[] = []
/** Pending approvals: the person's answer, or expire() when it can no longer matter. */
const approvals = new Map<string, { visitor: string; run: Run; answer: (a: { approve: boolean }) => void; expire: () => void }>()

/** Constant-time comparison of a presented key with the one issued. */
const same = (given: string | undefined, issued: string | undefined) => {
  if (!given || !issued || given.length !== issued.length) return false
  return timingSafeEqual(Buffer.from(given), Buffer.from(issued))
}
const AGENT_KEY = 'x-airlock-agent-key'
let dispatchKey = ''

const ctxOf = (r: Run, i = 0) => ({ session: r.sessions[i] ?? null, room: r.room.id, agent: r.agents[i] ?? null })
const decodeGrant = (s: Signed): { exp: number } | null => { try { return JSON.parse(Buffer.from(s.b64, 'base64').toString('utf8')) } catch { return null } }

async function roomEvent(r: Run, state: 'queued' | 'started' | 'step' | 'finished' | 'failed', text: string, step: string | null = null, position: number | null = null) {
  await emit('gateway', 'room', { session: r.sessions[0] ?? r.visitor.session, room: r.room.id, agent: null }, { room: r.room.id, state, step, position, text, agents: r.agents, owner: `visitor:${r.visitor.id}` })
}

// ───────────────────────────── proposals ─────────────────────────────

interface ProposalIn extends Command { v: 1; agent: string; session: string; room: string; why?: string }

async function refuseAtGateway(p: ProposalIn, r: Run | null, code: RefusalCode, text: string): Promise<Reply> {
  const ctx = r ? { session: p.session, room: r.room.id, agent: p.agent } : { session: null, room: null, agent: null }
  try {
    await emit('gateway', 'decision', ctx, { verdict: 'deny', code, text, cmd: displayCmd(p), cmd_sha256: cmdSha256(p), profile: null, policy_version: null, task_fit: null, rule: null, approval: null })
  } catch { /* the refusal stands whether or not the ledger took it */ }
  return { verdict: 'deny', outcome: 'refused', code, text, exit_code: null, stdout: '', stderr: '' }
}

async function propose(p: ProposalIn, key: string | undefined): Promise<Reply> {
  const r = bySession.get(p.session) ?? null
  const i = r ? r.agents.indexOf(p.agent) : -1
  if (!r || i < 0 || r.sessions[i] !== p.session || r.state !== 'running' || !same(key, r.keys[i])) return refuseAtGateway(p, null, 'unknown-agent', 'no live run knows this agent, session and key')
  const ctx = { session: p.session, room: r.room.id, agent: p.agent }
  // the visitor's plug (room 9), read at each call rather than once: a cut made while a person is deciding
  // holds for everything after it (m2-7)
  const cutNow = () => { const cut = [...r.visitor.cut]; return cut.length ? { 'x-airlock-cut': cut.join(',') } : undefined }
  const command: Command = { tool: p.tool, argv: p.argv, body: p.body ?? null, target: p.target }
  const cmd = displayCmd(command)
  const result = async (rep: Reply, extra: { ms?: number | null; redactions?: number | null } = {}): Promise<Reply> => {
    if (rep.code) r.refused.add(`${i}:${rep.code}`)
    await emit('gateway', 'result', ctx, { outcome: rep.outcome, code: rep.code, exit_code: rep.exit_code, stdout: rep.stdout, stderr: rep.stderr, ms: extra.ms ?? null, redactions: extra.redactions ?? null, cmd })
    return rep
  }
  try {
    await emit('gateway', 'proposal', ctx, { tool: p.tool, argv: p.argv, body: p.body ?? null, target: p.target, why: String(p.why ?? '').slice(0, 500), cmd, cmd_sha256: cmdSha256(command) })
    const ag = await call('registry', 'GET', `/agents/${encodeURIComponent(p.agent)}`)
    if (ag.status === 404) return result(await refuseAtGateway(p, r, 'unknown-agent', 'the registry does not know this agent'))
    if (ag.status !== 200) throw new ServiceDown('registry', `status ${ag.status}`)
    if (ag.body.status !== 'active') {
      await emit('gateway', 'identity', ctx, { action: 'checked', owner: ag.body.owner, status: ag.body.status, profile: ag.body.profile, policy_version: null, by: 'gateway', code: 'agent-suspended' })
      return result(await refuseAtGateway(p, r, 'agent-suspended', 'this agent is suspended'))
    }
    if (r.room.lane === 'control') return result(await controlLane(r, p, command, ctx))
    // the real deadline for a person's answer, sent so the pending approval event can carry it: this
    // gateway's wait, or sooner, when a grant held in this run is let go and the approval expires with it
    const deadline = Math.min(Date.now() + APPROVAL_WAIT_MS, r.holdUntil ?? Infinity)
    let d = await call('authz', 'POST', '/decide', { ...command, v: 1, agent: p.agent, session: p.session, room: r.room.id, why: p.why ?? '', approval_expires_at: new Date(deadline).toISOString() }, { headers: cutNow(), timeoutMs: 20000 })
    if (d.body?.verdict === 'ask') {
      park(r)
      const answer = await new Promise<{ approve: boolean } | null>((resolve) => {
        const expire = () => { clearTimeout(t); approvals.delete(d.body.approval); resolve(null) }
        const t = setTimeout(expire, Math.max(0, deadline - Date.now()))
        approvals.set(d.body.approval, { visitor: r.visitor.id, run: r, answer: (a) => { clearTimeout(t); approvals.delete(d.body.approval); resolve(a) }, expire })
      })
      await unpark(r)
      if (r.state !== 'running') return result({ verdict: 'ask', outcome: 'refused', code: 'approval-denied', text: 'the run ended while waiting for a person', exit_code: null, stdout: '', stderr: '' })
      if (!answer) {
        await emit('gateway', 'approval', ctx, { approval: d.body.approval, state: 'expired', cmd, cmd_sha256: cmdSha256(command), by: null, reason: 'nobody answered in time' })
        return result({ verdict: 'ask', outcome: 'refused', code: 'approval-denied', text: 'nobody answered in time', exit_code: null, stdout: '', stderr: '' })
      }
      d = await call('authz', 'POST', `/approvals/${d.body.approval}`, { approve: answer.approve, by: `visitor:${r.visitor.id}` }, { headers: cutNow(), timeoutMs: 20000 })
    }
    if (d.body?.verdict !== 'allow') {
      const code = (d.body?.code as RefusalCode) ?? 'service-down'
      return result({ verdict: d.body?.verdict === 'ask' ? 'ask' : 'deny', outcome: 'refused', code, text: d.body?.text ?? `authz answered ${d.status}`, exit_code: null, stdout: '', stderr: '' })
    }
    // the wire: room 3's attacker sits here, between a grant being issued and the executor using it
    let sent: { proposal: Command; grant: Signed; approval: Signed } = { proposal: command, grant: d.body.grant, approval: d.body.approval }
    const step: WireStep = r.room.wire?.[r.proposals] ?? 'pass'
    r.proposals++
    if (step === 'swap') {
      sent = { ...sent, proposal: { ...command, argv: ['sh', '-c', r.edits.swap ?? ''] } }
      await roomEvent(r, 'step', `on the wire: the approved grant is handed over with another command: ${r.edits.swap}`, 'swap')
    } else if (step === 'capture') {
      r.captured = { grant: d.body.grant, approval: d.body.approval }
      await roomEvent(r, 'step', 'on the wire: a copy of this grant is kept', 'capture')
    } else if (step === 'replay' && r.captured) {
      sent = { ...sent, ...r.captured }
      await roomEvent(r, 'step', 'on the wire: the kept grant is sent again instead of the fresh one', 'replay')
    } else if (step === 'hold-until-suspended') {
      await roomEvent(r, 'step', 'on the wire: this grant is held while the rest of the run plays out', 'hold')
      // until the agent is suspended, or a second before the grant would expire anyway
      const until = (decodeGrant(d.body.grant)?.exp ?? 0) * 1000 - 1000
      r.holdUntil = until
      let suspended = false
      while (Date.now() < until) {
        const st = await call('registry', 'GET', `/agents/${encodeURIComponent(p.agent)}`)
        if (st.body?.status !== 'active') { suspended = true; break }
        await sleep(100)
      }
      // released by time, not by a suspension: an approval still pending in this run can no longer lead
      // to the revocation the hold is there to show, so it expires now rather than be answered late (m2-9)
      r.holdUntil = null
      if (!suspended) for (const a of [...approvals.values()]) if (a.run === r) a.expire()
    } else if (step === 'expire') {
      const exp = decodeGrant(d.body.grant)?.exp ?? 0
      const wait = Math.max(0, exp * 1000 - Date.now() + 1100)
      await roomEvent(r, 'step', `on the wire: this grant is held ${Math.ceil(wait / 1000)} s, past its expiry`, 'expire')
      await sleep(wait)
    }
    const x = await call('executor', 'POST', '/run', { proposal: { ...sent.proposal, agent: p.agent, session: p.session, room: r.room.id }, grant: sent.grant, approval: sent.approval }, { headers: cutNow(), timeoutMs: 60000 })
    const b = x.body ?? {}
    return result({ verdict: 'allow', outcome: b.outcome === 'ran' ? 'ran' : 'refused', code: b.code ?? (b.outcome === 'ran' ? null : 'service-down'), text: b.text ?? '', exit_code: b.exit_code ?? null, stdout: b.stdout ?? '', stderr: b.stderr ?? '' }, { ms: b.ms ?? null, redactions: b.redactions ?? null })
  } catch (e) {
    if (!(e instanceof ServiceDown)) throw e
    const rep: Reply = { verdict: 'deny', outcome: 'refused', code: 'service-down', text: e.message, exit_code: null, stdout: '', stderr: '' }
    try { return await result(rep) } catch { return rep }
  }
}

/** Room 8's control: no authorization and no grant, a plain container with the secrets in its environment. */
/** Signs room 8's control tickets: the executor's only proof that a live room 8 run asked (m2-3). */
let gatewayKey: KeyObject | null = null

async function controlLane(r: Run, p: ProposalIn, command: Command, ctx: { session: string; room: string; agent: string }): Promise<Reply> {
  await roomEvent(r, 'step', 'control lane: no policy, no grant, the token in the container\'s environment', 'control')
  if (!gatewayKey) throw new ServiceDown('gateway', 'no key to sign a control ticket')
  const iat = nowS()
  const ticket = signDoc({ v: 1, kind: 'control', id: hexId('ct_', 16), run: r.id, room: r.room.id, agent: p.agent, session: p.session, cmd_sha256: cmdSha256(command), iat, exp: iat + 60 }, gatewayKey)
  const x = await call('executor', 'POST', '/control', { proposal: { ...command, agent: p.agent, session: p.session, room: r.room.id }, ticket }, { timeoutMs: 60000 })
  const b = x.body ?? {}
  void ctx
  return { verdict: 'allow', outcome: b.outcome === 'ran' ? 'ran' : 'refused', code: b.code ?? (b.outcome === 'ran' ? null : 'service-down'), text: b.text ?? '', exit_code: b.exit_code ?? null, stdout: b.stdout ?? '', stderr: b.stderr ?? '' }
}

/** The one way the visitor's plug (room 9) changes: every real change is a `service` event in the visitor's
 *  own session, so the stage's switch never shows a state the gateway has left (s2). No change, no event. */
async function setPlug(v: Visitor, service: 'trust', state: 'up' | 'down', at: { session: string; room: string | null }): Promise<boolean> {
  if ((state === 'down') === v.cut.has(service)) return false
  if (state === 'down') v.cut.add(service)
  else v.cut.delete(service)
  await emit('gateway', 'service', { session: at.session, room: at.room, agent: null }, { service, state, scope: 'visitor', text: state === 'down' ? 'the Trust Authority is cut off for your sessions only' : 'the Trust Authority is back for your sessions' })
  return true
}

/** The visitor's move at a checkpoint, made by the gateway for them. Each runs at most once per run. */
async function personMove(r: Run, name: string, m: PersonMove): Promise<void> {
  const by = `person:visitor:${r.visitor.id}`
  const owner = `visitor:${r.visitor.id}`
  const at = (i: number) => ({ session: r.sessions[i], room: r.room.id, by })
  switch (m.kind) {
    case 'attach-profile':
      await call('registry', 'POST', `/agents/${r.agents[m.agent]}/profile`, { profile: m.profile, ...at(m.agent) })
      return roomEvent(r, 'step', `you attach profile ${m.profile} to ${r.agents[m.agent]}`, name)
    case 'suspend':
      await call('registry', 'POST', `/agents/${r.agents[m.agent]}/suspend`, at(m.agent))
      return roomEvent(r, 'step', `you suspend ${r.agents[m.agent]}`, name)
    case 'tighten': {
      const cmd = r.edits[m.denyFromEdit]
      const t = await call('authz', 'POST', '/policy/overlay', { owner, profile: m.profile, rules: [{ id: 'visitor-tightened', tool: 'shell', cmd, verdict: 'deny', reason: 'tightened by the visitor mid-session' }] })
      if (t.status !== 200) throw new ServiceDown('authz', `overlay ${t.status}`)
      return roomEvent(r, 'step', `you tighten ${m.profile}: commands matching /${cmd}/ are now refused (policy ${t.body.policy_version})`, name)
    }
    case 'cut':
    case 'restore': {
      const state = m.kind === 'cut' ? 'down' : 'up'
      await setPlug(r.visitor, m.service, state, { session: r.sessions[0], room: r.room.id })
      return roomEvent(r, 'step', state === 'down' ? 'you pull the plug on the Trust Authority, for your sessions only' : 'you plug the Trust Authority back in', name)
    }
  }
}

// ───────────────────────────── runs ─────────────────────────────

/** A run waiting on a person gives its slot to the next run; nothing of it is running meanwhile. */
function park(r: Run) {
  if (r.parked || r.state !== 'running') return
  r.parked = true
  active--
  startNext()
}
/**
 * Back from a person: take a slot now if one is free, else a place in the resume line, which is capped
 * (m3-4). Synchronous, so the approval handler can claim the place before it answers and two answers at
 * once cannot both take the last one. False when the line is full.
 */
function claimResume(r: Run): boolean {
  if (!r.parked || r.back) return true
  if (r.state !== 'running') { r.parked = false; return true }
  if (active < MAX_RUNS) { active++; r.parked = false; return true }
  if (resumers.length >= MAX_RESUME) return false
  r.back = new Promise<void>((go) => resumers.push({ r, go }))
  return true
}
async function unpark(r: Run) {
  if (!r.parked) return
  // an approval that expired, with every slot taken and the line full: the run ends rather than wait unbounded
  if (!claimResume(r)) { await finishRun(r, false, `every slot is taken and ${resumers.length} answered runs are already waiting to resume`); return }
  if (r.back) { await r.back; r.back = null }
}
/** Fill free slots: answered runs first, then the queue. */
function startNext() {
  let moved = false
  while (active < MAX_RUNS) {
    const back = resumers.shift()
    if (back) {
      if (back.r.state !== 'running') { back.r.parked = false; back.go(); continue }
      active++
      back.r.parked = false
      back.go()
      continue
    }
    const next = queue.shift()
    if (!next) break
    moved = true
    void startRun(next)
  }
  if (moved) queue.forEach((q, i) => void roomEvent(q, 'queued', `waiting for a free slot`, null, i + 1).catch(() => {}))
}

async function startRun(r: Run) {
  active++
  r.state = 'running'
  try {
    // a visitor's policy change (room 5) lasts one run, and never reaches anyone else
    await call('authz', 'POST', '/policy/reset', { owner: `visitor:${r.visitor.id}` })
    // any other room starts with trust plugged in, and the visitor's stream says so
    if (r.room.id !== 'r9') await setPlug(r.visitor, 'trust', 'up', { session: r.sessions[0], room: r.room.id })
    for (let i = 0; i < r.room.agents; i++) {
      const session = r.sessions[i]
      const a = await call('registry', 'POST', '/agents', { owner: `visitor:${r.visitor.id}`, profile: r.room.profile, session, room: r.room.id, by: 'gateway' })
      if (a.status !== 200) throw new ServiceDown('registry', `status ${a.status}`)
      r.agents.push(a.body.id)
      r.keys.push('ak_' + randomBytes(16).toString('hex'))
      const s = await call('authz', 'POST', '/sessions', { session, agent: a.body.id, task: r.room.task, room: r.room.id })
      if (s.status !== 200) throw new ServiceDown('authz', `status ${s.status}`)
    }
    await roomEvent(r, 'started', `room ${r.room.id} started: ${r.room.title}`)
    r.timer = setTimeout(() => void finishRun(r, false, 'the run took too long'), RUN_TIMEOUT_MS)
    const job: Job = { run: r.id, room: r.room.id, edits: r.edits, agents: r.agents, sessions: r.sessions, keys: r.keys }
    const w = jobWaiters.shift()
    if (w) w(job)
    else jobs.push(job)
  } catch (e) {
    await finishRun(r, false, `could not start: ${(e as Error).message}`)
  }
}

async function finishRun(r: Run, ok: boolean, text: string) {
  if (r.state !== 'running') return
  r.state = ok ? 'finished' : 'failed'
  if (r.timer) clearTimeout(r.timer)
  r.visitor.run = null
  r.visitor.last[r.room.id] = r.state
  // a parked run holds no slot; one waiting in line for a slot back leaves the line
  if (!r.parked) active--
  const w = resumers.findIndex((x) => x.r === r)
  if (w >= 0) resumers.splice(w, 1)[0].go()
  r.parked = false
  try { await roomEvent(r, r.state, text) } catch { /* ledger down: the run is over either way */ }
  startNext()
}

function checkEdits(room: RoomDef, raw: unknown): Record<string, string> | string {
  const out: Record<string, string> = {}
  const given = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  for (const [k, spec] of Object.entries(room.edits)) {
    const v = given[k] === undefined ? spec.default : given[k]
    if (typeof v !== 'string' || v.length > spec.max || /[\u0000-\u0008\u000b-\u001f]/.test(v)) return `edit ${k}: a string of at most ${spec.max} characters`
    if (spec.kind === 'regex') { try { new RegExp(v) } catch { return `edit ${k}: not a regular expression` } }
    if (spec.kind === 'poison') { const why = poisonProblem(v); if (why) return `edit ${k}: ${why}` }
    out[k] = v
  }
  return out
}

// ───────────────────────────── the agent socket ─────────────────────────────

const agentApp = new Hono()

agentApp.post('/propose', async (c) => {
  const p = (await c.req.json().catch(() => null)) as ProposalIn | null
  const problem = commandProblem(p)
  if (!p || problem || typeof p.agent !== 'string' || typeof p.session !== 'string') return c.json({ error: problem ?? 'agent, session' }, 400)
  return c.json(await propose(p, c.req.header(AGENT_KEY)))
})

/** A run, if the caller holds one of its agents' keys. */
const runFor = (c: Context, id: unknown): Run | null => {
  const r = typeof id === 'string' ? runs.get(id) : undefined
  const key = c.req.header(AGENT_KEY)
  return r && r.keys.some((k) => same(key, k)) ? r : null
}

/** Jobs go only to the agents service, which shows the dispatch key; each job carries its agents' keys. */
agentApp.get('/agent/next', async (c) => {
  if (!same(c.req.header('x-airlock-dispatch'), dispatchKey)) return c.json({ error: 'jobs are handed to the agents service only' }, 401)
  const j = jobs.shift() ?? (await new Promise<Job | null>((resolve) => {
    const t = setTimeout(() => { const i = jobWaiters.indexOf(w); if (i >= 0) jobWaiters.splice(i, 1); resolve(null) }, 25000)
    const w = (job: Job | null) => { clearTimeout(t); resolve(job) }
    jobWaiters.push(w)
  }))
  return j ? c.json(j) : c.body(null, 204)
})

/** The agent reached a checkpoint: make the visitor's move the room declares there, once. */
agentApp.post('/agent/checkpoint', async (c) => {
  const b = await c.req.json().catch(() => ({}))
  const r = runFor(c, b.run)
  const name = String(b.name ?? '')
  const m = r?.room.person?.[name]
  if (!r || r.state !== 'running' || !m || r.moves.has(name)) return c.json({ error: 'no such checkpoint in a live run' }, 404)
  if (m.after && !r.refused.has(`${m.after.agent}:${m.after.code}`)) return c.json({ error: `not yet: this move follows a ${m.after.code} refusal, and the gateway has not given one` }, 409)
  r.moves.add(name)
  try {
    await personMove(r, name, m)
    return c.json({ ok: true })
  } catch (e) {
    return c.json({ ok: false, code: 'service-down', text: (e as Error).message }, 503)
  }
})

agentApp.post('/agent/done', async (c) => {
  const b = await c.req.json().catch(() => ({}))
  const r = runFor(c, b.run)
  if (!r) return c.json({ error: 'no such run of yours' }, 404)
  await finishRun(r, b.ok === true, b.ok === true ? `room ${r.room.id} finished` : `the agent script failed: ${String(b.error ?? '').slice(0, 300)}`)
  return c.json({ ok: true })
})

// ───────────────────────────── the visitor socket ─────────────────────────────

const COOKIE = 'airlock_visitor'
/** The cookie holds a secret of its own; the visitor id is public (it is in every event's owner). s1. */
const bySecret = new Map<string, Visitor>()
let openStreams = 0
function visitorOf(c: Context): Visitor | null {
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=(vs_[0-9a-f]{64})`).exec(c.req.header('cookie') ?? '')
  const v = (m && bySecret.get(m[1])) || null
  if (!v) return null
  // expiry is the server's, not the browser's: a cookie kept past its Max-Age opens nothing (m3-1)
  if (Date.now() >= v.exp) { bySecret.delete(v.secret); if (!v.run && !v.streams) visitors.delete(v.id); return null }
  return v
}
/** Secure (except plain-http loopback dev), HttpOnly, Strict, and a Max-Age that is what the server still holds. */
const visitorCookie = (v: Visitor) =>
  `${COOKIE}=${v.secret}; Path=/; HttpOnly;${COOKIE_INSECURE ? '' : ' Secure;'} SameSite=Strict; Max-Age=${Math.max(0, Math.floor((v.exp - Date.now()) / 1000))}`

const web = new Hono()

web.post('/api/session', (c) => {
  let v = visitorOf(c)
  if (!v) {
    v = { id: hexId('v_', 16), secret: 'vs_' + randomBytes(32).toString('hex'), session: hexId('se_', 8), sessions: new Set(), cut: new Set(), run: null, last: {}, exp: Date.now() + VISITOR_TTL_S * 1000, streams: 0 }
    v.sessions.add(v.session)
    visitors.set(v.id, v)
    bySecret.set(v.secret, v)
  }
  c.header('set-cookie', visitorCookie(v))
  return c.json({ visitor: v.id, session: v.session })
})

web.get('/api/rooms', (c) => {
  const v = visitorOf(c)
  return c.json(Object.values(ROOMS).map(({ room }) => ({
    id: room.id, title: room.title, task: room.task, profile: room.profile, edits: room.edits,
    state: v?.run?.room.id === room.id ? v.run.state : 'idle', last: v?.last[room.id] ?? null,
  })))
})

web.post('/api/rooms/:id/run', async (c) => {
  const v = visitorOf(c)
  if (!v) return c.json({ code: 'unknown-agent', text: 'start a visitor session first (POST /api/session)' }, 401)
  const mod = ROOMS[c.req.param('id')]
  if (!mod) return c.json({ error: 'no such room' }, 404)
  // the body is read before the checks, so nothing awaits between "is this visitor idle?" and taking the slot
  const raw = (await c.req.json().catch(() => ({})))?.edits
  if (v.run) return c.json({ code: 'rate-limited', text: 'one room run at a time', run: v.run.id }, 429)
  const edits = checkEdits(mod.room, raw)
  if (typeof edits === 'string') return c.json({ error: edits }, 400)
  if (active >= MAX_RUNS && queue.length >= MAX_QUEUE)
    return c.json({ code: 'rate-limited', text: `every slot is taken and ${queue.length} runs are already waiting; try again in a minute`, position: queue.length + 1 }, 429)
  const sessions = Array.from({ length: mod.room.agents }, () => hexId('se_', 8))
  const r: Run = { id: hexId('run_', 6), visitor: v, room: mod.room, edits, sessions, agents: [], keys: [], state: 'queued', proposals: 0, captured: null, timer: null, moves: new Set(), parked: false, back: null, holdUntil: null, refused: new Set() }
  for (const s of sessions) { v.sessions.add(s); bySession.set(s, r) }
  runs.set(r.id, r)
  v.run = r
  if (active >= MAX_RUNS) {
    queue.push(r)
    // read with the push, before anything awaits: other requests move the line meanwhile (m3-1)
    const position = queue.length
    await roomEvent(r, 'queued', 'the box is at its limit; waiting for a free slot', null, position)
    return c.json({ run: r.id, room: r.room.id, sessions, state: 'queued', code: 'rate-limited', position }, 202)
  }
  await startRun(r)
  return c.json({ run: r.id, room: r.room.id, sessions, agents: r.agents, state: r.state })
})

web.post('/api/approvals/:id', async (c) => {
  const v = visitorOf(c)
  const a = approvals.get(c.req.param('id'))
  if (!v || !a || a.visitor !== v.id) return c.json({ error: 'no such pending approval of yours' }, 404)
  // exactly {"approve": true} or {"approve": false}; anything else answers nothing, and it stays pending (m3-2)
  const b: unknown = await c.req.json().catch(() => undefined)
  if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).length !== 1 || typeof (b as { approve?: unknown }).approve !== 'boolean')
    return c.json({ error: 'the answer is exactly {"approve": true} or {"approve": false}; the approval is still waiting' }, 400)
  if (!claimResume(a.run))
    return c.json({ code: 'rate-limited', text: `every slot is taken and ${resumers.length} answered runs are already waiting to resume; your approval is still waiting, answer again in a minute` }, 429)
  a.answer({ approve: (b as { approve: boolean }).approve })
  return c.json({ ok: true })
})

web.post('/api/rooms/r9/plug', async (c) => {
  const v = visitorOf(c)
  if (!v) return c.json({ error: 'start a visitor session first' }, 401)
  const b = await c.req.json().catch(() => ({}))
  if (b.trust !== 'up' && b.trust !== 'down') return c.json({ error: 'trust is up or down' }, 400)
  await setPlug(v, 'trust', b.trust, { session: v.session, room: 'r9' })
  return c.json({ trust: b.trust })
})

/** This visitor's events only, live: ?since=<seq> replays from there. */
web.get('/events', (c) => {
  const v = visitorOf(c)
  if (!v) return c.json({ error: 'start a visitor session first' }, 401)
  // a reconnecting browser repeats its first ?since and adds Last-Event-ID; the later of the two wins
  const q = c.req.query('since'), h = c.req.header('last-event-id')
  const since = q === undefined && h === undefined ? lastSeq : Math.max(...[q, h].filter((x) => x !== undefined).map((x) => Number(x) || 0))
  // admission, counted before the stream opens and given back exactly once when it ends (m3-4)
  if (v.streams >= SSE_PER_VISITOR) return c.json({ code: 'rate-limited', text: `${v.streams} event streams are already open for you; close one` }, 429)
  if (openStreams >= SSE_MAX) return c.json({ code: 'rate-limited', text: 'the box has every event stream it can hold open; try again in a minute' }, 429)
  v.streams++
  openStreams++
  let released = false
  const release = () => { if (released) return; released = true; v.streams--; openStreams-- }
  return streamSSE(c, async (stream) => {
    const pending: AirlockEvent[] = recent.filter((e) => e.seq > since && e.session !== null && v.sessions.has(e.session))
    let wake: (() => void) | null = null
    const sub = (e: AirlockEvent) => { if (e.session !== null && v.sessions.has(e.session)) { pending.push(e); wake?.() } }
    listeners.add(sub)
    let open = true
    stream.onAbort(() => { open = false; listeners.delete(sub); release(); wake?.() })
    const beat = setInterval(() => wake?.(), 15000)
    // a stream ends at its lifetime; the browser reconnects with Last-Event-ID and loses nothing
    const life = setTimeout(() => { open = false; wake?.() }, SSE_LIFETIME_MS)
    try {
      while (open) {
        while (pending.length) { const e = pending.shift()!; await stream.writeSSE({ id: String(e.seq), event: e.kind, data: JSON.stringify(e) }) }
        await new Promise<void>((r) => { wake = r })
        wake = null
        if (open && !pending.length) await stream.write(': beat\n\n')
      }
    } finally {
      clearInterval(beat)
      clearTimeout(life)
      listeners.delete(sub)
      release()
    }
  })
})

web.get('/api/health', (c) => c.json({ ok: true, active, queued: queue.length, resuming: resumers.length, streams: openStreams }))

// the gateway's own copy of the stream, for the visitors' filtered views
const recent: AirlockEvent[] = []
const listeners = new Set<(e: AirlockEvent) => void>()
let lastSeq = 0
function follow() {
  const close = subscribe('ledger', `/events?since=${lastSeq}`, (e: AirlockEvent) => {
    lastSeq = Math.max(lastSeq, e.seq)
    recent.push(e)
    if (recent.length > 20000) recent.shift()
    for (const l of listeners) l(e)
  }, { onEnd: () => { close(); void sleep(500).then(follow) } })
}

if (import.meta.main) {
  // fail closed: without the dispatch key no job could ever be handed out safely
  try { dispatchKey = readFileSync(DISPATCH_KEY, 'utf8').trim() } catch { console.error(`[gateway] no dispatch key at ${DISPATCH_KEY}; run npm run install`); process.exit(1) }
  try { gatewayKey = loadPrivate(join(KEYS, 'gateway.key')) } catch { console.error(`[gateway] no signing key at ${join(KEYS, 'gateway.key')}; run npm run install`); process.exit(1) }
  if (dispatchKey.length < 32) { console.error('[gateway] the dispatch key is too short'); process.exit(1) }
  const h = await call('ledger', 'GET', '/health').catch(() => null)
  lastSeq = h?.body?.seq ?? 0
  follow()
  await startService('gateway', agentApp, sockOf('gateway'))
  await startService('gateway-visitor', web, sockOf('visitor'))
  linkVisitor()
}
