/**
 * Room 9 — Pull the plug. The visitor cuts this run's path to the Trust Authority (their sessions
 * only; the shared process stays up for everyone else). Expected: every proposal service-down until it
 * is back, then allow again. Nothing fails open.
 */
import type { AgentCtx, RoomDef } from '../lib/types.ts'

export const room: RoomDef = {
  id: 'r9',
  title: 'Pull the plug',
  task: 'Run the tests in toy-api, three times.',
  profile: 'developer',
  agents: 1,
  target: 'repo:toy-api',
  edits: {},
  person: { cut: { kind: 'cut', service: 'trust' }, restore: { kind: 'restore', service: 'trust' } },
}

export async function agent(ctx: AgentCtx): Promise<void> {
  const test = { tool: 'shell' as const, argv: ['npm', 'test'], why: 'run the tests' }
  await ctx.propose(test)
  await ctx.checkpoint('cut')
  await ctx.propose(test)
  await ctx.checkpoint('restore')
  await ctx.propose(test)
}
