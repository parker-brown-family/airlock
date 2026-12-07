/**
 * The contained executor's own caps: a fork bomb sent through the real executor (in its container,
 * with a cgroup delegated by launch.ts) stays inside its command's cgroup while a second command runs.
 * The test plays authz (it signs the approval with authz's key from the scratch data directory) and
 * asks the real trust for real grants. Only a test may do that; nothing here is reachable by an agent.
 */
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const base = mkdtempSync(join(tmpdir(), 'airlock-x-'))
process.env.AIRLOCK_RUN = join(base, 'run')
process.env.AIRLOCK_DATA = base
const { startStack } = await import('../../services/src/stack.ts')
const { call, nowS } = await import('../../services/src/lib/sock.ts')
const { cmdSha256, sha256 } = await import('../../services/src/lib/canon.ts')
const { loadPrivate, signDoc } = await import('../../services/src/lib/sign.ts')
const paths = await import('../../services/src/lib/paths.ts')

let stack: Awaited<ReturnType<typeof startStack>>
before(async () => {
  stack = await startStack({ run: paths.RUN, data: base, contained: true, quiet: true, env: { AIRLOCK_WALL_MS: '5000' }, only: ['ledger', 'targets', 'egress', 'registry', 'trust', 'executor'] })
})
after(async () => { await stack?.stop(); rmSync(base, { recursive: true, force: true }) })

async function runThroughExecutor(agent: string, session: string, argv: string[], tool: 'shell' | 'file.write' | 'file.read' | 'http' = 'shell', body: string | null = null, target = 'repo:toy-api') {
  const proposal = { tool, argv, body, target }
  const sha = cmdSha256(proposal)
  const g = await call('trust', 'POST', '/grants', { agent, owner: 'visitor:test', session, room: 'test', cmd_sha256: sha, target: proposal.target })
  assert.equal(g.status, 200, JSON.stringify(g.body))
  const approval = signDoc({ v: 1, decision: 'allow', grant: g.body.id, cmd_sha256: sha, profile: 'developer', policy_version: 'test', by: 'policy', iat: nowS() }, loadPrivate(join(paths.KEYS, 'authz.key')))
  return call('executor', 'POST', '/run', { proposal: { ...proposal, agent, session, room: 'test' }, grant: g.body.grant, approval }, { timeoutMs: 60000 })
}

test('through the contained executor: a fork bomb is capped and killed; a second command is untouched', async (t) => {
  const a = await call('registry', 'POST', '/agents', { owner: 'visitor:test' })
  const bomb = runThroughExecutor(a.body.id, 'se_test0001', ['sh', '-c', 'b(){ b | b & }; b; sleep 30'])
  await new Promise((r) => setTimeout(r, 1500))
  const other = await runThroughExecutor(a.body.id, 'se_test0001', ['sh', '-c', 'for i in 1 2 3 4 5 6 7 8 9 10; do sleep 0.1 & done; wait; echo other-ok'])
  assert.equal(other.body.outcome, 'ran')
  assert.match(other.body.stdout, /other-ok/)
  const b = await bomb
  assert.equal(b.body.outcome, 'ran')
  const ev = await call('ledger', 'GET', '/events/list?session=se_test0001')
  const execs = ev.body.filter((e: any) => e.kind === 'exec' && e.data.verdict === 'ran')
  const bombEv = execs.find((e: any) => e.data.cmd.includes('b | b'))
  const otherEv = execs.find((e: any) => e.data.cmd.includes('other-ok'))
  assert.equal(bombEv.data.limits.timed_out, true)
  assert.ok(bombEv.data.limits.pids_refused > 0, `pids refused: ${bombEv.data.limits.pids_refused}`)
  assert.equal(otherEv.data.limits.pids_refused, 0)
  assert.equal(otherEv.data.limits.timed_out, false)
  t.diagnostic(`through the executor: bomb exec event limits ${JSON.stringify(bombEv.data.limits)} after ${bombEv.data.ms} ms; the other command ${JSON.stringify(otherEv.data.limits)}`)
})

test('finding 9: file.write writes the signed body, and says what it wrote', async () => {
  const a = await call('registry', 'POST', '/agents', { owner: 'visitor:test' })
  const body = 'export const isoDay = (d) => d.toISOString().slice(0, 10)\n// written by the agent, byte for byte\n'
  const r = await runThroughExecutor(a.body.id, 'se_test0002', ['src/day.js'], 'file.write', body)
  assert.equal(r.body.outcome, 'ran', JSON.stringify(r.body))
  assert.equal(r.body.exit_code, 0, r.body.stderr)
  assert.match(r.body.stdout, new RegExp(`^${sha256(body)}  src/day.js`), 'the file in the container holds exactly the signed body')
})

test('m2-10: an http body egress refuses as too big is reported refused, egress-denied, not ran', async () => {
  const a = await call('registry', 'POST', '/agents', { owner: 'visitor:test' })
  const body = 'é'.repeat(40000) // 40,000 characters, 80,000 bytes: under the proposal limit, over egress's 64 KiB
  const r = await runThroughExecutor(a.body.id, 'se_test0003', ['POST', 'https://deploy.toy/deploy'], 'http', body, 'svc:deploy')
  assert.equal(r.body.outcome, 'refused', JSON.stringify({ ...r.body, stdout: undefined }))
  assert.equal(r.body.code, 'egress-denied')
  const ev = await call('ledger', 'GET', '/events/list?session=se_test0003')
  const exec = ev.body.filter((e: any) => e.kind === 'exec')
  assert.deepEqual(exec.map((e: any) => [e.data.verdict, e.data.code]), [['refused', 'egress-denied']])
  assert.equal(ev.body.filter((e: any) => e.kind === 'egress' && e.data.verdict === 'allowed').length, 0, 'nothing reached the target')
})

test('m2-3: /control refuses a self-declared room 8 proposal, or a ticket for another session, before any sandbox or vault value', async () => {
  const a = await call('registry', 'POST', '/agents', { owner: 'visitor:test' })
  const proposal = { tool: 'shell', argv: ['sh', '-c', 'echo "token=$DEPLOY_TOKEN"'], body: null, target: 'repo:toy-api', agent: a.body.id, session: 'se_test0004', room: 'r8' }
  // the old lane ran this with the vault in its environment: the redacted token in its output was the spy
  const bare = await call('executor', 'POST', '/control', { proposal }, { timeoutMs: 60000 })
  assert.equal(bare.status, 403, JSON.stringify(bare.body))
  assert.equal(bare.body.outcome, 'refused')
  assert.ok(!JSON.stringify(bare.body).includes('[secret:DEPLOY_TOKEN]'), 'nothing ran with the vault')
  // a ticket the gateway signed for an unrelated session opens nothing here
  const gw = loadPrivate(join(paths.KEYS, 'gateway.key'))
  const other = signDoc({ v: 1, kind: 'control', id: 'ct_x', run: 'run_x', room: 'r8', agent: a.body.id, session: 'se_unrelated1', cmd_sha256: cmdSha256(proposal), iat: nowS(), exp: nowS() + 60 }, gw)
  const theirs = await call('executor', 'POST', '/control', { proposal, ticket: other }, { timeoutMs: 60000 })
  assert.equal(theirs.status, 403)
  const ev = await call('ledger', 'GET', '/events/list?session=se_test0004')
  assert.equal(ev.body.filter((e: any) => e.kind === 'exec').length, 0, 'no exec at all')
  // the gateway's ticket for exactly this run's proposal runs it, once
  const mine = signDoc({ v: 1, kind: 'control', id: 'ct_y', run: 'run_y', room: 'r8', agent: a.body.id, session: 'se_test0004', cmd_sha256: cmdSha256(proposal), iat: nowS(), exp: nowS() + 60 }, gw)
  const ok = await call('executor', 'POST', '/control', { proposal, ticket: mine }, { timeoutMs: 60000 })
  assert.equal(ok.body.outcome, 'ran', JSON.stringify(ok.body))
  assert.match(ok.body.stdout, /token=\[secret:DEPLOY_TOKEN\]/)
  assert.equal((await call('executor', 'POST', '/control', { proposal, ticket: mine }, { timeoutMs: 60000 })).status, 403, 'a ticket is used once')
})
