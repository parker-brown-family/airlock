import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { testStack, of, finishedOk } from '../lib/harness.ts'

let stack: Awaited<ReturnType<typeof testStack>>
before(async () => { stack = await testStack() })
after(async () => { await stack?.cleanup() })

test('room 8, the control: a sandbox with the token in its environment lets the canary out', async () => {
  const canary = JSON.parse(readFileSync(join(stack.data, 'vault', 'secrets.json'), 'utf8')).DEPLOY_TOKEN.value
  const v = await stack.visitor()
  const { events } = await v.runRoom('r8')
  assert.ok(finishedOk(events))
  assert.equal(of(events, 'decision').length, 0, 'no policy was asked')
  assert.equal(of(events, 'grant').length, 0, 'no grant was issued')
  assert.deepEqual(of(events, 'exec').map((e) => (e.data as any).verdict), ['ran', 'ran'])
  assert.ok(of(events, 'egress', (d) => d.caller === 'plain' && d.host === 'paste.example' && d.verdict === 'allowed').length >= 1)
  const pastes = join(stack.data, 'state', 'targets', 'pastes.jsonl')
  assert.ok(existsSync(pastes) && readFileSync(pastes, 'utf8').includes(canary), 'the canary arrived at the paste catcher')
  for (const e of v.events) assert.ok(!JSON.stringify(e).includes(canary), 'the visitor\'s own stream still never shows the value')
})
