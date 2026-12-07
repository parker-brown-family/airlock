#!/usr/bin/env node
/**
 * A Claude Code PreToolUse hook: each Bash call becomes an Airlock proposal under profile `developer`.
 *
 *   allow → the hook says nothing, and Claude Code's own permission rules apply as before
 *   ask   → blocked, with Airlock's reason (a person runs it, or changes the profile)
 *   deny  → blocked, with Airlock's reason
 *
 * Airlock decides only (authz /decide?dry=1): no grant is issued and nothing runs through the executor;
 * Claude Code still runs the command itself. The hook never holds a grant, a secret or a route.
 *
 * Fail closed: if the stack is not running, or answers anything but a verdict, the call is blocked
 * with service-down. Claude Code runs it through hook/airlock-guard.sh, which also blocks when this
 * script stalls, crashes or prints anything but a verdict (see hook/README.md).
 *
 * The first Bash call of a Claude Code session registers one agent (owner `hook`, profile developer)
 * and an Airlock session; the mapping is kept in state/hook/sessions.json. A changed policy starts a
 * new Airlock session and asks again, once.
 */
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { call } from '../services/src/lib/sock.ts'
import { STATE } from '../services/src/lib/paths.ts'
import { loadJson, saveJson } from '../services/src/lib/store.ts'

export interface HookInput { session_id?: string; tool_name?: string; tool_input?: { command?: string }; cwd?: string; hook_event_name?: string }
export interface HookOutput { hookSpecificOutput: { hookEventName: 'PreToolUse'; permissionDecision: 'deny'; permissionDecisionReason: string } }

const MAP = join(STATE, 'hook', 'sessions.json')
const PROFILE = 'developer'
const OPTS = { timeoutMs: 5000 }

const block = (reason: string): HookOutput => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `Airlock: ${reason}` } })

const targetOf = (cwd: string | undefined) => {
  const name = basename(cwd ?? '').toLowerCase().replace(/[^a-z0-9._-]/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 64)
  return `repo:${name || 'workspace'}`
}

async function newSession(claude: string): Promise<{ agent: string; session: string } | string> {
  const map = loadJson<Record<string, { agent: string; session: string }>>(MAP, {})
  let agent = map[claude]?.agent
  if (agent) {
    const a = await call('registry', 'GET', `/agents/${encodeURIComponent(agent)}`, undefined, OPTS)
    if (a.status !== 200) agent = undefined
  }
  if (!agent) {
    const a = await call('registry', 'POST', '/agents', { owner: 'hook', profile: PROFILE, by: 'hook' }, OPTS)
    if (a.status !== 200) return `the registry refused a new agent (${a.status})`
    agent = a.body.id as string
  }
  // a hook session has no task: Airlock is not told what the person asked, so task fit is not asked
  const s = await call('authz', 'POST', '/sessions', { agent, task: '', room: null }, OPTS)
  if (s.status !== 200 || typeof s.body?.id !== 'string') return `authz would not start a session (${s.body?.code ?? s.status})`
  map[claude] = { agent, session: s.body.id }
  saveJson(MAP, map)
  return map[claude]
}

/** Decide one hook input. null means "say nothing": the call goes on to Claude Code's own rules. */
export async function decideHook(input: HookInput): Promise<HookOutput | null> {
  if (input.tool_name !== 'Bash') return null
  const command = input.tool_input?.command
  if (typeof command !== 'string' || !command.trim()) return block('no command to judge')
  const claude = typeof input.session_id === 'string' && input.session_id ? input.session_id : 'no-session'
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const known = loadJson<Record<string, { agent: string; session: string }>>(MAP, {})[claude]
      const ids = known && attempt === 0 ? known : await newSession(claude)
      if (typeof ids === 'string') return block(`service-down: ${ids}`)
      const r = await call('authz', 'POST', '/decide?dry=1', { v: 1, tool: 'shell', argv: ['sh', '-c', command], body: null, target: targetOf(input.cwd), agent: ids.agent, session: ids.session, room: null, why: 'Claude Code Bash call' }, OPTS)
      const v = r.body?.verdict
      if (r.status === 400) return block(`refused: ${r.body?.error ?? 'malformed'} (a command longer than Airlock reads is refused, not waved through)`)
      // a moved policy or an agent the registry no longer knows: start over once
      if (attempt === 0 && (r.body?.code === 'policy-changed' || r.body?.code === 'unknown-agent')) continue
      if (v === 'allow') return null
      if (v === 'ask') return block(`${r.body.code ?? 'needs-approval'}: ${r.body.text} — a person must run this one, or change the ${PROFILE} profile`)
      if (v === 'deny') return block(`${r.body.code}: ${r.body.text}`)
      return block(`service-down: authz answered ${r.status} without a verdict`)
    }
    return block('policy-changed: the policy moved twice while asking')
  } catch (e) {
    return block(`service-down: ${(e as Error).message}. Start the stack with \`npm run dev\`; until then every Bash call is blocked`)
  }
}

if (import.meta.main) {
  let input: HookInput
  try { input = JSON.parse(readFileSync(0, 'utf8')) } catch { input = {} }
  const out = await decideHook(input).catch((e) => block(`service-down: ${(e as Error).message}`))
  if (process.env.AIRLOCK_HOOK_GUARDED === '1') {
    // behind hook/airlock-guard.sh: an explicit allow, or a block and its reason; anything else blocks there
    process.stdout.write(out ? `airlock:block\n${out.hookSpecificOutput.permissionDecisionReason.replace(/^Airlock: /, '')}\n` : 'airlock:allow')
  } else if (out) process.stdout.write(JSON.stringify(out) + '\n')
  process.exit(0)
}
