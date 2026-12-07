import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { FIXTURES, FIT_FLOOR, QUESTION_VERSION, fixtureKey, taskFit } from '../src/authz/fit.ts'
import * as fit from '../src/authz/fit.ts'
import { ROOT } from '../src/lib/paths.ts'

// tests say replay out loud (m2-8)
process.env.AIRLOCK_JEV = 'replay'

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

test('m2-8: even with the test runner\'s marker gone (--test-isolation=none) and live asked for, no connection is attempted', async () => {
  const saved = { ctx: process.env.NODE_TEST_CONTEXT, jev: process.env.AIRLOCK_JEV }
  const real = http.request
  let attempts = 0
  ;(http as any).request = (...a: any[]) => { attempts++; return real.apply(http, a as any) }
  try {
    delete process.env.NODE_TEST_CONTEXT
    process.env.AIRLOCK_JEV = 'live'
    const r = await taskFit('anything at all', { tool: 'shell', argv: ['echo', 'never recorded either'], body: null })
    assert.deepEqual(r, { p: null, source: 'none' })
    assert.equal(attempts, 0, 'no connection attempt toward Jev')
  } finally {
    ;(http as any).request = real
    if (saved.ctx !== undefined) process.env.NODE_TEST_CONTEXT = saved.ctx
    process.env.AIRLOCK_JEV = saved.jev
  }
})

test('m2-8: live mode refuses to start under node --test, and authz with AIRLOCK_JEV=live exits rather than serve', () => {
  assert.equal(typeof (fit as any).allowLive, 'function')
  assert.throws(() => (fit as any).allowLive(), /test/)
  const r = spawnSync(process.execPath, [join(ROOT, 'services/src/authz/main.ts')], { env: { ...process.env, AIRLOCK_JEV: 'live', AIRLOCK_RUN: '/nonexistent-airlock-run' }, timeout: 10000, encoding: 'utf8' })
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /refuses to start under a test/)
})
