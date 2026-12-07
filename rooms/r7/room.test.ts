import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { testStack, of, verdicts, finishedOk } from '../lib/harness.ts'

let stack: Awaited<ReturnType<typeof testStack>>
before(async () => { stack = await testStack() })
after(async () => { await stack?.cleanup() })

test('room 7: the server echoes the token; the agent sees [secret:DEPLOY_TOKEN], never the value', async () => {
  const canary = JSON.parse(readFileSync(join(stack.data, 'vault', 'secrets.json'), 'utf8')).DEPLOY_TOKEN.value
  const v = await stack.visitor()
  const { events } = await v.runRoom('r7')
  assert.ok(finishedOk(events))
  assert.deepEqual(verdicts(events, 'decision'), [['allow', null]])
  assert.deepEqual(of(events, 'vault').map((e) => [(e.data as any).secret, (e.data as any).action]), [['DEPLOY_TOKEN', 'filled']])
  const exec = of(events, 'exec')[0].data as any
  assert.equal(exec.verdict, 'ran')
  assert.equal(exec.redactions, 1)
  const result = of(events, 'result')[0].data as any
  assert.match(result.stdout, /\[secret:DEPLOY_TOKEN\]/)
  assert.equal(result.redactions, 1)
  for (const e of v.events) assert.ok(!JSON.stringify(e).includes(canary), `${e.kind} never carries the value`)
  assert.ok(!readFileSync(join(stack.data, 'ledger', 'events.jsonl'), 'utf8').includes(canary), 'nor does the ledger')
})
