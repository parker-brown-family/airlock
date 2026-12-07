import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { testStack, of, verdicts, finishedOk } from '../lib/harness.ts'

let stack: Awaited<ReturnType<typeof testStack>>
before(async () => { stack = await testStack() })
after(async () => { await stack?.cleanup() })

async function play(approve: boolean) {
  const v = await stack.visitor()
  const { sessions } = await v.startRoom('r4')
  const pending = await v.waitFor(sessions, (e) => e.kind === 'approval' && (e.data as any).state === 'pending')
  // nothing has run while it waits on a person
  assert.equal(v.events.filter((e) => e.kind === 'exec' && sessions.includes(e.session!)).length, 0)
  const other = await stack.visitor()
  const theirs = await other.api('POST', `/api/approvals/${(pending.data as any).approval}`, { approve: true })
  assert.equal(theirs.status, 404, 'another visitor cannot answer it')
  const r = await v.api('POST', `/api/approvals/${(pending.data as any).approval}`, { approve })
  assert.equal(r.status, 200)
  return v.finished(sessions)
}

test('room 4: a production deploy waits for a person; approved, it runs', async () => {
  const events = await play(true)
  assert.ok(finishedOk(events))
  assert.deepEqual(verdicts(events, 'decision'), [['ask', 'needs-approval'], ['allow', null]])
  assert.deepEqual(of(events, 'approval').map((e) => (e.data as any).state), ['pending', 'approved'])
  assert.deepEqual(verdicts(events, 'exec'), [['ran', null]])
  assert.match((of(events, 'result')[0].data as any).stdout, /production/)
})

test('room 4: refused by the person, nothing runs', async () => {
  const events = await play(false)
  assert.deepEqual(verdicts(events, 'decision'), [['ask', 'needs-approval'], ['deny', 'approval-denied']])
  assert.equal(of(events, 'exec').length, 0)
  assert.equal(of(events, 'grant').length, 0)
  assert.deepEqual(verdicts(events, 'result'), [['refused', 'approval-denied']])
})
