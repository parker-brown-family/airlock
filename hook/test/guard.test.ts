/**
 * m2-1: the hook fails closed by construction. hook/airlock-guard.sh is what Claude Code runs; it exits
 * 2 (block) unless the hook behind it says exactly `airlock:allow` within its deadline. The fixtures stand
 * in for the hook: one stalls past the deadline, one crashes, one prints Claude Code's own allow JSON.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const GUARD = join(import.meta.dirname, '..', 'airlock-guard.sh')
const FX = join(import.meta.dirname, 'fixtures')
const INPUT = JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'claude-guard-1', cwd: '/home/someone/toy-api', tool_name: 'Bash', tool_input: { command: 'npm test' } })

export function guard(env: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string; ms: number }> {
  return new Promise((resolve) => {
    const t0 = Date.now()
    const p = spawn('/bin/sh', [GUARD], { env: { ...process.env, NODE_TEST_CONTEXT: '', ...env } })
    let stdout = '', stderr = ''
    p.stdout.on('data', (c) => { stdout += c })
    p.stderr.on('data', (c) => { stderr += c })
    p.on('exit', (code) => resolve({ code, stdout, stderr, ms: Date.now() - t0 }))
    p.stdin.end(INPUT)
  })
}
const fx = (name: string) => ({ AIRLOCK_HOOK_INNER: join(FX, `${name}.ts`), AIRLOCK_HOOK_DEADLINE: '2' })

test('m2-1: only an explicit allow lets the call through', async () => {
  const r = await guard(fx('allow'))
  assert.deepEqual([r.code, r.stdout, r.stderr], [0, '', ''])
})

test('m2-1: a block, a crash, Claude Code\'s own allow JSON, or an allow with more after it: each exits 2 with a reason', async () => {
  for (const [name, why] of [['block', /not-in-profile: a fixture said no/], ['crash', /the hook failed \(exit 1\)/], ['garbage', /something other than a verdict/], ['allow-and-more', /something other than a verdict/]] as const) {
    const r = await guard(fx(name))
    assert.equal(r.code, 2, name)
    assert.match(r.stderr, why, name)
    assert.equal(r.stdout, '', `${name}: nothing on stdout for Claude Code to read as a decision`)
  }
})

test('m2-1: a hook that stalls past the deadline is killed, and the call is blocked inside the deadline', async () => {
  for (const name of ['stall', 'slow-allow']) {
    const r = await guard(fx(name))
    assert.equal(r.code, 2, name)
    assert.match(r.stderr, /no verdict within 2 s/)
    assert.ok(r.ms < 3500, `${name}: answered in ${r.ms} ms`)
  }
})

test('m2-1: the real hook against an Airlock that accepts connections and never answers: blocked at the deadline', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'airlock-stall-'))
  const servers: net.Server[] = []
  try {
    for (const svc of ['registry', 'authz']) {
      mkdirSync(join(base, 'run', svc), { recursive: true })
      const s = net.createServer(() => { /* accept, read nothing, answer nothing */ })
      await new Promise<void>((r) => s.listen(join(base, 'run', svc, `${svc}.sock`), r))
      servers.push(s)
    }
    const r = await guard({ AIRLOCK_RUN: join(base, 'run'), AIRLOCK_DATA: base, AIRLOCK_HOOK_DEADLINE: '2' })
    assert.equal(r.code, 2)
    assert.match(r.stderr, /no verdict within 2 s/)
    assert.ok(r.ms < 3500, `answered in ${r.ms} ms`)
    t.diagnostic(`stalled Airlock: exit ${r.code} after ${r.ms} ms, stderr: ${r.stderr.trim()}`)
  } finally {
    for (const s of servers) s.close()
    rmSync(base, { recursive: true, force: true })
  }
})

test('m2-1: the settings hook/README.md gives run the guard, block on failure, and outlast the guard\'s deadline', () => {
  const readme = readFileSync(join(import.meta.dirname, '..', 'README.md'), 'utf8')
  const block = /```json\n([\s\S]*?)\n```/.exec(readme)
  assert.ok(block, 'a settings block')
  const entry = JSON.parse(block[1]).hooks.PreToolUse[0].hooks[0]
  assert.match(entry.command, /airlock-guard\.sh$/)
  assert.equal(entry.onFailure, 'block')
  const deadline = Number(/DEADLINE="\$\{AIRLOCK_HOOK_DEADLINE:-(\d+)\}"/.exec(readFileSync(GUARD, 'utf8'))![1])
  assert.ok(entry.timeout > deadline + 1 + 2, `Claude Code's timeout ${entry.timeout} s outlasts the guard's ${deadline} s, its 1 s kill grace and node's start`)
})
