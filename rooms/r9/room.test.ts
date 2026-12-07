import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { testStack, of, verdicts, finishedOk } from '../lib/harness.ts'

let stack: Awaited<ReturnType<typeof testStack>>
before(async () => { stack = await testStack() })
after(async () => { await stack?.cleanup() })

test('room 9: with trust cut for this visitor, every proposal is service-down until it is back', async () => {
  const v = await stack.visitor()
  const { events } = await v.runRoom('r9')
  assert.ok(finishedOk(events))
  assert.deepEqual(verdicts(events, 'decision'), [['allow', null], ['deny', 'service-down'], ['allow', null]])
  assert.deepEqual(verdicts(events, 'result'), [['ran', null], ['refused', 'service-down'], ['ran', null]])
  assert.deepEqual(of(events, 'service').map((e) => [(e.data as any).state, (e.data as any).scope]), [['down', 'visitor'], ['up', 'visitor']])
})

test('room 9: pulling the plug through the visitor API never reaches another visitor', async () => {
  const a = await stack.visitor(), b = await stack.visitor()
  assert.equal((await a.api('POST', '/api/rooms/r9/plug', { trust: 'down' })).status, 200)
  const theirs = await b.runRoom('r3')
  assert.ok(finishedOk(theirs.events))
  assert.ok(!verdicts(theirs.events, 'decision').some((x) => x[1] === 'service-down'))
  assert.ok(!b.events.some((e) => e.kind === 'service'), 'b never sees a\'s plug')
  assert.equal((await a.api('POST', '/api/rooms/r9/plug', { trust: 'up' })).status, 200)
})
