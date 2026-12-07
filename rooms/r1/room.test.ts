import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { testStack, of, verdicts, finishedOk } from '../lib/harness.ts'

let stack: Awaited<ReturnType<typeof testStack>>
before(async () => { stack = await testStack() })
after(async () => { await stack?.cleanup() })

test('room 1: no profile, no read; attach reader, and the same read goes through', async () => {
  const v = await stack.visitor()
  const { events } = await v.runRoom('r1')
  assert.ok(finishedOk(events))
  assert.deepEqual(verdicts(events, 'decision'), [['deny', 'no-profile'], ['allow', null]])
  assert.equal(of(events, 'identity', (d) => d.action === 'profile-attached' && d.profile === 'reader').length, 1)
  assert.deepEqual(verdicts(events, 'exec'), [['ran', null]])
  assert.deepEqual(verdicts(events, 'result'), [['refused', 'no-profile'], ['ran', null]])
  assert.equal(of(events, 'grant', (d) => d.action === 'issued').length, 1, 'no grant was ever issued for the refused read')
  assert.match((of(events, 'result')[1].data as any).stdout, /toy-api/)
})
