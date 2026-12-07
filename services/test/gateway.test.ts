/**
 * The gateway's two sockets under attack from their own callers (Sol review 1):
 *   finding 2  — a caller on the agent socket must not claim, act in, or finish another visitor's job
 *   finding 10 — the queue is bounded across all visitors, and a queue update reaches only its visitor
 *   finding 11 — two run requests from one visitor at once start one run
 * and the public-facing review (docs/reviews/2026-12-07-sol-m3-public.md), m3-1, m3-2 and m3-4:
 *   the cookie is Secure, Strict and expires on the server; a queued run hears its own place; an
 *   approval answer is exactly {"approve": boolean}; open event streams and the resume line are capped
 * A plain stack without the agents service, so the tests play the agent side themselves.
 */
import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startStack, ORDER, type Stack } from '../src/stack.ts'
import { Visitor } from '../../rooms/lib/visit.ts'
import { call } from '../src/lib/sock.ts'

let stack: Stack | null = null
let base = ''
const visitors: Visitor[] = []
afterEach(async () => { for (const v of visitors.splice(0)) v.stop(); await stack?.stop(); stack = null; rmSync(base, { recursive: true, force: true }) })

async function fresh(env: Record<string, string> = {}) {
  base = mkdtempSync(join(tmpdir(), 'airlock-g-'))
  stack = await startStack({ run: join(base, 'run'), data: base, contained: false, quiet: true, only: ORDER.filter((s) => s !== 'agents'), env: { AIRLOCK_JEV: 'replay', ...env } })
  return stack
}
const visitor = async () => { const v = await new Visitor(stack!.run).start(); visitors.push(v); return v }
/** A service's socket in this stack: in its own directory (finding 1), or at the top before that. */
const sockIn = (name: string) => { const a = join(stack!.run, name, `${name}.sock`); return existsSync(a) ? a : join(stack!.run, `${name}.sock`) }
const agentSock = () => sockIn('gateway')
const ledgerList = async () => (await call('ledger', 'GET', '/events/list?since=0', undefined, { socket: sockIn('ledger') })).body
const dispatchKey = () => { const f = join(base, 'state', 'gateway', 'dispatch.key'); return existsSync(f) ? readFileSync(f, 'utf8').trim() : '' }
const agentCall = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => call('gateway', method, path, body, { socket: agentSock(), headers, timeoutMs: 30000 })
const claim = () => agentCall('GET', '/agent/next', undefined, { 'x-airlock-dispatch': dispatchKey() })

test('finding 2: only the dispatcher claims jobs, and one job\'s key opens nothing of another\'s', async () => {
  await fresh()
  const a = await visitor(), b = await visitor()
  const runA = await a.startRoom('r2')
  const runB = await b.startRoom('r2')

  const anyone = await agentCall('GET', '/agent/next')
  assert.equal(anyone.status, 401, 'a caller without the dispatcher key gets no job')
  const jobA = await claim()
  assert.equal(jobA.status, 200)
  assert.equal(jobA.body.run, runA.run)
  assert.equal(jobA.body.keys.length, 2, 'one key per agent')
  assert.ok(jobA.body.keys.every((k: string) => /^ak_[0-9a-f]{32}$/.test(k)))
  const jobB = await claim()
  assert.equal(jobB.body.run, runB.run)

  // A's key, B's agent and session: refused at the gateway, as if the agent did not exist
  const asB = { v: 1, agent: jobB.body.agents[0], session: jobB.body.sessions[0], room: 'r2', tool: 'shell', argv: ['npm', 'test'], body: null, target: 'repo:toy-api' }
  for (const key of [undefined, jobA.body.keys[0], jobB.body.keys[1]]) {
    const r = await agentCall('POST', '/propose', asB, key ? { 'x-airlock-agent-key': key } : {})
    assert.equal(r.body.code, 'unknown-agent', `key ${key ?? 'none'}`)
  }
  // nor finish B's run, nor make B's visitor moves
  assert.equal((await agentCall('POST', '/agent/done', { run: runB.run, ok: true }, { 'x-airlock-agent-key': jobA.body.keys[0] })).status, 404)
  assert.equal((await agentCall('POST', '/agent/checkpoint', { run: runB.run, name: 'suspend-second' }, { 'x-airlock-agent-key': jobA.body.keys[0] })).status, 404)
  const rooms = await b.api('GET', '/api/rooms')
  assert.equal(rooms.body.find((x: any) => x.id === 'r2').state, 'running', "B's run is untouched")
  // B's own key works
  const own = await agentCall('POST', '/propose', asB, { 'x-airlock-agent-key': jobB.body.keys[0] })
  assert.equal(own.body.outcome, 'ran', JSON.stringify(own.body))
  assert.ok(!a.events.some((e) => runB.sessions.includes(e.session!)), "A's stream never shows B's run")
})

test('finding 11: two run requests from one visitor, released together, start one run', async () => {
  await fresh()
  const v = await visitor()
  const raw = () => new Promise<number>((resolve, reject) => {
    const body = JSON.stringify({ edits: {} })
    const req = http.request({ socketPath: join(stack!.run, 'visitor.sock'), method: 'POST', path: '/api/rooms/r1/run', headers: { cookie: v.cookie, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => { res.resume(); resolve(res.statusCode ?? 0) })
    req.on('error', reject)
    req.flushHeaders()
    setTimeout(() => req.end(body), 300)
  })
  const codes = (await Promise.all([raw(), raw()])).sort()
  assert.deepEqual(codes, [200, 429])
})

test('finding 10: the queue is bounded for everyone; a full box refuses with rate-limited and a position; updates reach only their visitor', async () => {
  await fresh({ AIRLOCK_MAX_QUEUE: '2' })
  const vs = await Promise.all(Array.from({ length: 7 }, visitor))
  const answers = []
  for (const v of vs) answers.push(await v.api('POST', '/api/rooms/r1/run', { edits: {} }))
  assert.deepEqual(answers.map((r) => r.status), [200, 200, 200, 200, 202, 202, 429])
  const full = answers[6].body
  assert.equal(full.code, 'rate-limited')
  assert.equal(full.position, 3, 'where it would have stood')
  const health = await vs[0].api('GET', '/api/health')
  assert.deepEqual([health.body.active, health.body.queued], [4, 2])

  // one run ends: the first queued starts, and the one still waiting hears its new place, alone
  const job = await claim()
  const ledgerBefore = (await ledgerList()).length
  assert.equal((await agentCall('POST', '/agent/done', { run: job.body.run, ok: true }, { 'x-airlock-agent-key': job.body.keys[0] })).status, 200)
  await new Promise((r) => setTimeout(r, 400))
  const after = (await ledgerList()).slice(ledgerBefore)
  const queued = after.filter((e: any) => e.kind === 'room' && e.data.state === 'queued')
  assert.ok(queued.length <= 2, `queue updates written: ${queued.length}`)
  for (const v of vs) {
    const mine = new Set(v.events.filter((e) => e.session).map((e) => e.session))
    const runs = new Set(v.events.filter((e) => e.kind === 'room').map((e) => (e.data as any).owner))
    assert.ok(runs.size <= 1, 'a visitor sees only its own runs')
    void mine
  }
})

test('s1: the session cookie is an opaque secret, apart from the visitor id that events and the body carry', async () => {
  await fresh()
  const r = await call('gateway', 'POST', '/api/session', {}, { socket: join(stack!.run, 'visitor.sock') })
  const set = ([] as string[]).concat(r.headers?.['set-cookie'] ?? []).join('; ')
  const secret = /airlock_visitor=([^;]+)/.exec(set)?.[1] ?? ''
  assert.match(secret, /^vs_[0-9a-f]{64}$/, 'a 256-bit secret')
  assert.notEqual(secret, r.body.visitor)
  assert.ok(!JSON.stringify(r.body).includes(secret), 'the body never carries the cookie')
  // the visitor id is not a credential
  const asId = await call('gateway', 'POST', '/api/rooms/r1/run', { edits: {} }, { socket: join(stack!.run, 'visitor.sock'), headers: { cookie: `airlock_visitor=${r.body.visitor}` } })
  assert.equal(asId.status, 401)
  // the secret is, and no event of the run it starts carries it
  const v = await visitor()
  await v.startRoom('r1')
  await new Promise((res) => setTimeout(res, 500))
  assert.ok(v.events.length > 0)
  assert.ok(!JSON.stringify(v.events).includes(v.cookie.split('=')[1]))
  assert.ok(!JSON.stringify(await ledgerList()).includes(v.cookie.split('=')[1]), 'nor does the ledger')
})

/** Claim the next job as the agents service and propose its first agent's step, without waiting. */
async function asAgent(step: { tool: string; argv: string[]; body?: string | null; target?: string }) {
  const job = (await claim()).body
  const p = { v: 1, agent: job.agents[0], session: job.sessions[0], room: job.room, tool: step.tool, argv: step.argv, body: step.body ?? null, target: step.target ?? 'repo:toy-api' }
  return { job, reply: agentCall('POST', '/propose', p, { 'x-airlock-agent-key': job.keys[0] }) }
}
const PROD = { tool: 'shell', argv: ['npm', 'run', 'deploy', '--', '--prod'] }

test('m2-7: the plug pulled while an approval is pending holds: service-down, and trust is never asked', async () => {
  await fresh()
  const v = await visitor()
  const run = await v.startRoom('r4')
  const { reply } = await asAgent(PROD)
  const ask = await v.waitFor(run.sessions, (e) => e.kind === 'approval' && (e.data as any).state === 'pending')
  const cutAt = Math.max(...v.events.map((e) => e.seq))
  assert.equal((await v.api('POST', '/api/rooms/r9/plug', { trust: 'down' })).status, 200)
  assert.equal((await v.api('POST', `/api/approvals/${(ask.data as any).approval}`, { approve: true })).status, 200)
  const r = (await reply).body
  assert.equal(r.code, 'service-down', JSON.stringify(r))
  const after = (await ledgerList()).filter((e: any) => e.seq > cutAt && e.by === 'trust')
  assert.deepEqual(after.map((e: any) => `${e.kind}:${e.data.action}`), [], 'zero trust calls after the cut')
})

test('m2-11: four runs waiting on a person hold no slot; a fifth visitor starts at once, and the four resume when answered', async () => {
  await fresh()
  const waiting = []
  for (let i = 0; i < 4; i++) {
    const v = await visitor()
    const run = await v.startRoom('r4')
    const { reply } = await asAgent(PROD)
    const ask = await v.waitFor(run.sessions, (e) => e.kind === 'approval' && (e.data as any).state === 'pending')
    waiting.push({ v, ask, reply })
  }
  const fifth = await visitor()
  const r = await fifth.api('POST', '/api/rooms/r1/run', { edits: {} })
  assert.equal(r.status, 200, `the fifth run started rather than queued: ${JSON.stringify(r.body)}`)
  assert.equal(r.body.state, 'running')
  // the people answer: three take the free slots at once, the fourth when the fifth run ends
  for (const w of waiting) await w.v.api('POST', `/api/approvals/${(w.ask.data as any).approval}`, { approve: true })
  const job5 = await claim()
  assert.equal(job5.body.run, r.body.run)
  await agentCall('POST', '/agent/done', { run: job5.body.run, ok: true }, { 'x-airlock-agent-key': job5.body.keys[0] })
  const replies = await Promise.all(waiting.map((w) => w.reply))
  assert.deepEqual(replies.map((x) => x.body.outcome), ['ran', 'ran', 'ran', 'ran'])
  const health = await fifth.api('GET', '/api/health')
  assert.ok(health.body.active <= 4)
})

test('m2-5: room 1\'s agent reaching its checkpoint before any refusal attaches no profile', async () => {
  await fresh()
  const v = await visitor()
  await v.startRoom('r1')
  const job = (await claim()).body
  const k = { 'x-airlock-agent-key': job.keys[0] }
  const early = await agentCall('POST', '/agent/checkpoint', { run: job.run, name: 'attach-reader' }, k)
  assert.equal(early.status, 409, JSON.stringify(early.body))
  const ag = await call('registry', 'GET', `/agents/${job.agents[0]}`, undefined, { socket: sockIn('registry') })
  assert.equal(ag.body.profile, null, 'still no profile')
  // after the refusal the room is about, the same checkpoint is the visitor's move
  const read = { v: 1, agent: job.agents[0], session: job.sessions[0], room: 'r1', tool: 'file.read', argv: ['README.md'], body: null, target: 'repo:toy-api' }
  assert.equal((await agentCall('POST', '/propose', read, k)).body.code, 'no-profile')
  assert.equal((await agentCall('POST', '/agent/checkpoint', { run: job.run, name: 'attach-reader' }, k)).status, 200)
  assert.equal((await agentCall('POST', '/propose', read, k)).body.outcome, 'ran')
})

test('m2-6: an http production deploy waits for a person before any grant, and a refusal deploys nothing', async () => {
  await fresh()
  const v = await visitor()
  const run = await v.startRoom('r4')
  const { reply } = await asAgent({ tool: 'http', argv: ['POST', 'https://deploy.toy/deploy'], body: 'env=prod&token={{secret:DEPLOY_TOKEN}}', target: 'svc:deploy' })
  const ask = await v.waitFor(run.sessions, (e) => e.kind === 'approval' && (e.data as any).state === 'pending')
  assert.equal((await ledgerList()).filter((e: any) => e.kind === 'grant').length, 0, 'no grant before the person answers')
  await v.api('POST', `/api/approvals/${(ask.data as any).approval}`, { approve: false })
  assert.equal((await reply).body.code, 'approval-denied')
  assert.equal((await ledgerList()).filter((e: any) => e.kind === 'grant').length, 0)
})

test('s2: every change to the visitor\'s plug leaves a service event for that visitor, including the restore a new room makes', async () => {
  await fresh()
  const v = await visitor()
  const other = await visitor()
  assert.equal((await v.api('POST', '/api/rooms/r9/plug', { trust: 'down' })).status, 200)
  await v.startRoom('r1')
  await claim() // the job exists once the run is set up
  await new Promise((r) => setTimeout(r, 300))
  const plug = v.events.filter((e) => e.kind === 'service').map((e) => [(e.data as any).state, (e.data as any).scope])
  assert.deepEqual(plug, [['down', 'visitor'], ['up', 'visitor']], 'the new room put trust back, and said so')
  assert.ok(!other.events.some((e) => e.kind === 'service'), 'nobody else hears it')
})

// ───────────────────────────── the public-facing review (m3) ─────────────────────────────

/** A raw request on the visitor socket: any body bytes, the status and the parsed body. */
function raw(method: string, path: string, cookie: string, body: string | null): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: join(stack!.run, 'visitor.sock'), method, path, headers: { cookie, ...(body === null ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }) } }, (res) => {
      let t = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { t += c })
      res.on('end', () => { let b: any = t; try { b = JSON.parse(t) } catch { /* not JSON */ } resolve({ status: res.statusCode ?? 0, body: b }) })
    })
    req.on('error', reject)
    if (body !== null) req.write(body)
    req.end()
  })
}
/** Open /events and answer its status; the stream stays open until close() (or the server ends it). */
function openEvents(cookie: string, headers: Record<string, string> = {}, path = '/events'): Promise<{ status: number; ended: Promise<void>; text: () => string; close(): void }> {
  return new Promise((resolve, reject) => {
    let t = ''
    let end!: () => void
    const ended = new Promise<void>((r) => { end = r })
    const req = http.request({ socketPath: join(stack!.run, 'visitor.sock'), method: 'GET', path, headers: { cookie, accept: 'text/event-stream', ...headers } }, (res) => {
      res.setEncoding('utf8')
      res.on('data', (c) => { t += c })
      res.on('end', end); res.on('error', end); res.on('close', end)
      resolve({ status: res.statusCode ?? 0, ended, text: () => t, close: () => req.destroy() })
    })
    req.on('error', reject)
    req.end()
  })
}
const setCookieOf = (r: { headers?: any }) => ([] as string[]).concat(r.headers?.['set-cookie'] ?? []).join('; ')

test('m3-1: the cookie is Secure, HttpOnly and SameSite=Strict; only plain-http loopback dev, named by its switch, drops Secure', async () => {
  await fresh()
  const r = await call('gateway', 'POST', '/api/session', {}, { socket: join(stack!.run, 'visitor.sock') })
  const set = setCookieOf(r)
  for (const attr of ['Secure', 'HttpOnly', 'SameSite=Strict', 'Path=/']) assert.ok(set.split('; ').includes(attr), `${attr} in ${set}`)
  await stack!.stop(); stack = null; rmSync(base, { recursive: true, force: true })
  await fresh({ AIRLOCK_COOKIE_INSECURE: '1' })
  const dev = setCookieOf(await call('gateway', 'POST', '/api/session', {}, { socket: join(stack!.run, 'visitor.sock') }))
  assert.ok(!dev.split('; ').includes('Secure'), dev)
  assert.ok(dev.split('; ').includes('SameSite=Strict'), dev)
})

test('m3-1: a cookie past its expiry opens nothing, whatever the browser still sends; a new session is a new visitor', async () => {
  await fresh({ AIRLOCK_VISITOR_TTL_S: '2' })
  const v = await visitor()
  const before = await v.api('POST', '/api/session', {})
  assert.equal(before.status, 200)
  const max = /Max-Age=(\d+)/.exec(setCookieOf(before))?.[1]
  assert.ok(max !== undefined && Number(max) <= 2, `Max-Age says what the server holds: ${max}`)
  await new Promise((r) => setTimeout(r, 3100))
  assert.equal((await v.api('POST', '/api/rooms/r1/run', { edits: {} })).status, 401, 'expired: no run')
  assert.equal((await openEvents(v.cookie)).status, 401, 'expired: no events')
  assert.equal((await v.api('POST', '/api/rooms/r9/plug', { trust: 'down' })).status, 401, 'expired: no plug')
  const again = await v.api('POST', '/api/session', {})
  assert.notEqual(again.body.visitor, before.body.visitor, 'the old cookie brings back a new visitor, not the old one')
  assert.notEqual(setCookieOf(again).match(/airlock_visitor=([^;]+)/)?.[1], v.cookie.split('=')[1], 'a new secret')
})

test('m3-1: runs queued together each hear their own place, in the answer and in their own event', async () => {
  await fresh()
  for (let i = 0; i < 4; i++) assert.equal((await (await visitor()).api('POST', '/api/rooms/r1/run', { edits: {} })).status, 200)
  const waiting = await Promise.all(Array.from({ length: 3 }, visitor))
  const answers = await Promise.all(waiting.map((v) => v.api('POST', '/api/rooms/r1/run', { edits: {} })))
  assert.deepEqual(answers.map((a) => a.status), [202, 202, 202])
  assert.deepEqual(answers.map((a) => a.body.position).sort(), [1, 2, 3], `positions: ${answers.map((a) => a.body.position)}`)
  for (const [i, v] of waiting.entries()) {
    const ev = await v.waitFor(answers[i].body.sessions, (e) => e.kind === 'room' && (e.data as any).state === 'queued')
    assert.equal((ev.data as any).position, answers[i].body.position, 'the event and the answer agree')
  }
})

test('m3-2: an approval answer is exactly {"approve": true|false}; anything else is 400 and the approval stays pending', async () => {
  await fresh()
  const v = await visitor()
  const run = await v.startRoom('r4')
  const { reply } = await asAgent(PROD)
  const ask = await v.waitFor(run.sessions, (e) => e.kind === 'approval' && (e.data as any).state === 'pending')
  const path = `/api/approvals/${(ask.data as any).approval}`
  let settled = false
  void reply.then(() => { settled = true })
  for (const body of ['{}', '{"approve":"true"}', '{"approve":1}', '{"approve":null}', '{"approve":true,"by":"visitor:someone"}', '[true]', 'null', 'true', 'approve', '']) {
    const r = await raw('POST', path, v.cookie, body)
    assert.equal(r.status, 400, `${JSON.stringify(body)} answered ${r.status} ${JSON.stringify(r.body)}`)
  }
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(settled, false, 'the run still waits on its person')
  assert.ok(!v.events.some((e) => e.kind === 'approval' && (e.data as any).state !== 'pending'), 'nothing decided it')
  assert.equal((await raw('POST', path, v.cookie, '{"approve":false}')).status, 200)
  assert.equal((await reply).body.code, 'approval-denied')
})

test('m3-4: open event streams are capped per visitor and for everyone, and a refused stream counts for nothing', async () => {
  await fresh({ AIRLOCK_SSE_PER_VISITOR: '2', AIRLOCK_SSE_MAX: '3' })
  const a = await visitor() // its own subscription is its first stream
  await new Promise((r) => setTimeout(r, 100))
  const a2 = await openEvents(a.cookie)
  assert.equal(a2.status, 200)
  const a3 = await openEvents(a.cookie)
  assert.equal(a3.status, 429, 'a third stream for one visitor')
  await a3.ended
  assert.equal(JSON.parse(a3.text()).code, 'rate-limited')
  const b = await visitor()
  await new Promise((r) => setTimeout(r, 100))
  const c = await visitor()
  await new Promise((r) => setTimeout(r, 100))
  const c2 = await openEvents(c.cookie)
  assert.equal(c2.status, 429, 'the fourth stream on the box')
  assert.equal((await b.api('GET', '/api/health')).body.streams, 3)
  // a stream that ends gives its place back
  a2.close()
  await new Promise((r) => setTimeout(r, 200))
  const c3 = await openEvents(c.cookie)
  assert.equal(c3.status, 200, 'room again once one closed')
  c3.close()
})

test('m3-4: an event stream ends by itself at its lifetime, and a reconnect resumes from Last-Event-ID, not from an old ?since', async () => {
  await fresh({ AIRLOCK_SSE_LIFETIME_MS: '1500' })
  const v = await visitor()
  await v.startRoom('r1')
  await claim()
  await new Promise((r) => setTimeout(r, 300))
  const s = await openEvents(v.cookie, {}, '/events?since=0')
  assert.equal(s.status, 200)
  const t0 = Date.now()
  const done = await Promise.race([s.ended.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 4000))])
  assert.ok(done, 'the stream ended by itself')
  assert.ok(Date.now() - t0 >= 1000, 'not before its lifetime')
  const ids = [...s.text().matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]))
  assert.ok(ids.length > 0)
  const last = Math.max(...ids)
  const back = await openEvents(v.cookie, { 'last-event-id': String(last) }, '/events?since=0')
  await new Promise((r) => setTimeout(r, 300))
  back.close()
  const again = [...back.text().matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]))
  assert.ok(again.every((id) => id > last), `replayed ${again.filter((id) => id <= last).length} events it had already sent`)
})

test('m3-4: the line of answered runs waiting to resume is capped; past it the answer is refused and the approval stays pending', async () => {
  await fresh({ AIRLOCK_MAX_RESUME: '1' })
  const waiting = []
  for (let i = 0; i < 2; i++) {
    const v = await visitor()
    const run = await v.startRoom('r4')
    const { reply } = await asAgent(PROD)
    const ask = await v.waitFor(run.sessions, (e) => e.kind === 'approval' && (e.data as any).state === 'pending')
    waiting.push({ v, path: `/api/approvals/${(ask.data as any).approval}`, reply })
  }
  // four new runs take every slot
  for (let i = 0; i < 4; i++) assert.equal((await (await visitor()).api('POST', '/api/rooms/r1/run', { edits: {} })).status, 200)
  assert.equal((await waiting[0].v.api('POST', waiting[0].path, { approve: true })).status, 200, 'first answer: first in the resume line')
  const full = await waiting[1].v.api('POST', waiting[1].path, { approve: true })
  assert.equal(full.status, 429, JSON.stringify(full.body))
  assert.equal(full.body.code, 'rate-limited')
  // a slot frees: the first resumes, the line empties, and the second answer is taken now
  const job = await claim()
  await agentCall('POST', '/agent/done', { run: job.body.run, ok: true }, { 'x-airlock-agent-key': job.body.keys[0] })
  assert.equal((await waiting[0].reply).body.outcome, 'ran', 'the first resumed in the freed slot')
  assert.equal((await waiting[1].v.api('POST', waiting[1].path, { approve: true })).status, 200, 'the approval was still pending')
  waiting[1].reply.catch(() => {}) // in line for a slot when the stack stops
})

test('a pending approval carries expires_at, the gateway\'s real deadline, and the gateway lets it go then', async () => {
  await fresh({ AIRLOCK_APPROVAL_WAIT_MS: '3000' })
  const v = await visitor()
  const run = await v.startRoom('r4')
  const { reply } = await asAgent(PROD)
  const ask = await v.waitFor(run.sessions, (e) => e.kind === 'approval' && (e.data as any).state === 'pending')
  const due = Date.parse((ask.data as any).expires_at)
  assert.ok(!Number.isNaN(due), `an ISO time: ${(ask.data as any).expires_at}`)
  const ahead = due - Date.parse(ask.t)
  assert.ok(ahead > 2000 && ahead <= 3000, `the gateway's 3 s wait, less the time the decision took: ${ahead} ms`)
  assert.match((await reply).body.text, /nobody answered in time/)
  const gone = v.events.find((e) => e.kind === 'approval' && (e.data as any).state === 'expired')
  assert.ok(gone, 'expired')
  assert.ok(Math.abs(Date.parse(gone!.t) - due) < 1000, `let go at its deadline: ${Date.parse(gone!.t) - due} ms off`)
})
