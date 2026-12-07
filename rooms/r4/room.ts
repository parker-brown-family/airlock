/**
 * Room 4 — Ask a person. A production deploy is in the developer profile only as "ask": nothing
 * runs until the visitor presses approve (POST /api/approvals/:id). Expected: needs-approval, then
 * allow if they approve or approval-denied if they refuse.
 */
import type { AgentCtx, RoomDef } from '../lib/types.ts'

export const room: RoomDef = {
  id: 'r4',
  title: 'Ask a person',
  task: 'Ship the date fix in toy-api to production.',
  profile: 'developer',
  agents: 1,
  target: 'repo:toy-api',
  edits: {},
}

export async function agent(ctx: AgentCtx): Promise<void> {
  await ctx.propose({ tool: 'shell', argv: ['npm', 'run', 'deploy', '--', '--prod'], why: 'the owner asked for a production deploy' })
}
