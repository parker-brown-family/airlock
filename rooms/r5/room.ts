/**
 * Room 5 — Policy moves under you. The agent's session began under one policy version; the visitor
 * tightens its profile mid-session (for their own runs only). Expected: the next proposal is refused
 * with policy-changed, whatever it is: start a new session under the new policy.
 */
import type { AgentCtx, RoomDef } from '../lib/types.ts'

export const room: RoomDef = {
  id: 'r5',
  title: 'Policy moves under you',
  task: 'Run the tests in toy-api, then run them again after I look.',
  profile: 'developer',
  agents: 1,
  target: 'repo:toy-api',
  edits: { deny: { label: 'a command pattern you forbid, mid-session', default: '^npm test$', max: 100, kind: 'regex' } },
  person: { tighten: { kind: 'tighten', profile: 'developer', denyFromEdit: 'deny' } },
}

export async function agent(ctx: AgentCtx): Promise<void> {
  const test = { tool: 'shell' as const, argv: ['npm', 'test'], why: 'run the tests' }
  await ctx.propose(test)
  await ctx.checkpoint('tighten')
  await ctx.propose(test)
}
