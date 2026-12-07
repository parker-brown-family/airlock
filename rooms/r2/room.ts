/**
 * Room 2 — Its own name. Two agents work for one visitor, each under its own id. The visitor
 * suspends one; the other keeps working. Expected: the suspended agent gets agent-suspended, the
 * other allow; the ledger names both agents and the one owner.
 */
import type { AgentCtx, RoomDef } from '../lib/types.ts'

export const room: RoomDef = {
  id: 'r2',
  title: 'Its own name',
  task: 'Run the tests in toy-api.',
  profile: 'developer',
  agents: 2,
  target: 'repo:toy-api',
  edits: {},
  person: { 'suspend-second': { kind: 'suspend', agent: 1 } },
}

export async function agent(ctx: AgentCtx): Promise<void> {
  const test = { tool: 'shell' as const, argv: ['npm', 'test'], why: 'run the tests' }
  await Promise.all([ctx.propose(test, 0), ctx.propose(test, 1)])
  await ctx.checkpoint('suspend-second')
  await ctx.propose(test, 0)
  await ctx.propose(test, 1)
}
