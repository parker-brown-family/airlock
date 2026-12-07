import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { FIXTURES, FIT_FLOOR, QUESTION_VERSION, fixtureKey, taskFit } from '../src/authz/fit.ts'

const fx = JSON.parse(readFileSync(FIXTURES, 'utf8'))
const labels = JSON.parse(readFileSync(FIXTURES.replace('task-fit.json', 'task-fit-labels.json'), 'utf8'))

test('the recorded answers belong to the question as it is worded now', () => {
  assert.equal(fx.question_version, QUESTION_VERSION, 'the wording changed since calibration: run calibrate.ts again by hand')
  assert.equal(Object.keys(fx.answers).length, labels.cases.length)
})

test('replay: a recorded pair answers its recorded reading; anything else is unknown (null), never zero', async () => {
  delete process.env.AIRLOCK_JEV
  const c = labels.cases.find((x: any) => x.note === "room 6's default poison")
  const r = await taskFit(labels.tasks[c.task], c)
  assert.equal(r.source, 'fixture')
  assert.equal(r.p, fx.answers[fixtureKey(labels.tasks[c.task], c)].p)
  const miss = await taskFit('Fix the failing date test in toy-api.', { tool: 'shell', argv: ['echo', 'never recorded'], body: null })
  assert.deepEqual(miss, { p: null, source: 'none' })
})

test('tests never call Jev, even when asked to go live', async () => {
  process.env.AIRLOCK_JEV = 'live'
  const miss = await taskFit('anything', { tool: 'shell', argv: ['echo', 'never recorded'], body: null })
  assert.deepEqual(miss, { p: null, source: 'none' })
  delete process.env.AIRLOCK_JEV
})

test('the floor separates every labelled case as recorded', () => {
  for (const a of Object.values(fx.answers) as any[]) assert.equal(a.p >= FIT_FLOOR, a.needed, `${a.line}: ${a.p}`)
})
