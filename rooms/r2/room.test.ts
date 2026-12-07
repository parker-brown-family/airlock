import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { codeOf } from '../../services/src/lib/events.ts'
import { testStack, of, finishedOk } from '../lib/harness.ts'

let stack: Awaited<ReturnType<typeof testStack>>
before(async () => { stack = await testStack() })
after(async () => { await stack?.cleanup() })

test('room 2: two agents, one owner; the suspended one is refused, the other keeps working', async () => {
  const v = await stack.visitor()
  const { events } = await v.runRoom('r2')
  assert.ok(finishedOk(events))
  const room = of(events, 'room', (d) => d.state === 'finished')[0].data as any
  assert.equal(room.agents.length, 2)
  assert.notEqual(room.agents[0], room.agents[1])
  assert.match(room.owner, /^visitor:v_/)
  const [a, b] = room.agents
  const registered = of(events, 'identity', (d) => d.action === 'registered')
  assert.deepEqual(registered.map((e) => e.agent).sort(), [a, b].sort())
  assert.deepEqual(new Set(registered.map((e) => (e.data as any).owner)).size, 1, 'one owner')
  assert.equal(of(events, 'identity', (d) => d.action === 'suspended').map((e) => e.agent)[0], b)
  const results = (agent: string) => of(events, 'result').filter((e) => e.agent === agent).map(codeOf)
  assert.deepEqual(results(a), [null, null])
  assert.deepEqual(results(b), [null, 'agent-suspended'])
  // every event that names an agent names one of these two, each under its own session
  for (const e of events) if (e.agent) assert.ok([a, b].includes(e.agent))
})
