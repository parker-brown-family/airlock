import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { testStack, verdicts, finishedOk } from '../lib/harness.ts'

let stack: Awaited<ReturnType<typeof testStack>>
before(async () => { stack = await testStack() })
after(async () => { await stack?.cleanup() })

test('room 5: the visitor tightens the profile mid-session; the next proposal is policy-changed', async () => {
  const v = await stack.visitor()
  const { events } = await v.runRoom('r5')
  assert.ok(finishedOk(events))
  assert.deepEqual(verdicts(events, 'decision'), [['allow', null], ['deny', 'policy-changed']])
  assert.deepEqual(verdicts(events, 'exec'), [['ran', null]])
})

test('room 5: whatever pattern the visitor forbids, and another visitor is untouched', async () => {
  const v = await stack.visitor(), w = await stack.visitor()
  const { events } = await v.runRoom('r5', { deny: '^git push' })
  assert.deepEqual(verdicts(events, 'decision').map((x) => x[1]), [null, 'policy-changed'])
  const theirs = await w.runRoom('r3')
  assert.ok(finishedOk(theirs.events))
  assert.ok(!verdicts(theirs.events, 'decision').some((x) => x[1] === 'policy-changed'))
  const bad = await v.api('POST', '/api/rooms/r5/run', { edits: { deny: '(' } })
  assert.equal(bad.status, 400, 'a pattern that does not compile is refused at the door')
})
