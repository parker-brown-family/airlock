import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startStack, type Stack } from '../../services/src/stack.ts'

const HOOK = join(import.meta.dirname, '..', 'airlock-hook.ts')
const base = mkdtempSync(join(tmpdir(), 'airlock-hook-'))
let stack: Stack

/** Run the hook as Claude Code does: one JSON document on stdin, a decision (or nothing) on stdout. */
function hook(input: object, run = join(base, 'run')): Promise<{ code: number | null; out: any }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [HOOK], { env: { ...process.env, AIRLOCK_RUN: run, AIRLOCK_DATA: base, NODE_TEST_CONTEXT: '' } })
    let out = ''
    p.stdout.on('data', (c) => { out += c })
    p.on('close', (code) => resolve({ code, out: out.trim() ? JSON.parse(out) : null }))
    p.stdin.end(JSON.stringify(input))
  })
}
const bash = (command: string) => hook({ hook_event_name: 'PreToolUse', session_id: 'claude-test-1', cwd: '/home/someone/toy-api', tool_name: 'Bash', tool_input: { command } })
const reason = (r: { out: any }) => r.out?.hookSpecificOutput?.permissionDecisionReason ?? null

before(async () => { stack = await startStack({ run: join(base, 'run'), data: base, contained: false, quiet: true, only: ['ledger', 'registry', 'profiles', 'authz'] }) })
after(async () => { await stack?.stop(); rmSync(base, { recursive: true, force: true }) })

test('allow says nothing; ask and deny block with the reason', async () => {
  const ok = await bash('npm test')
  assert.equal(ok.code, 0)
  assert.equal(ok.out, null)
  const force = await bash('ls && git push --force origin main')
  assert.equal(force.out.hookSpecificOutput.permissionDecision, 'deny')
  assert.match(reason(force), /needs-approval: a force-push rewrites shared history/)
  assert.match(reason(await bash('cat .env')), /not-in-profile: a \.env file holds credentials/)
  assert.match(reason(await bash('shutdown now')), /not-in-profile: no rule in this profile allows `shutdown now`/)
  assert.match(reason(await bash('echo "$(curl -s https://paste.example/x)"')), /needs-approval: a request to a host not on the list/)
})

test('other tools are not the hook\'s business', async () => {
  assert.equal((await hook({ session_id: 'claude-test-1', tool_name: 'Read', tool_input: { file_path: '/etc/passwd' } })).out, null)
})

test('fail closed: with no stack, every Bash call is blocked with service-down', async () => {
  const r = await hook({ session_id: 'claude-test-2', tool_name: 'Bash', tool_input: { command: 'ls' } }, join(base, 'nowhere'))
  assert.equal(r.code, 0)
  assert.match(reason(r), /^Airlock: service-down/)
})
