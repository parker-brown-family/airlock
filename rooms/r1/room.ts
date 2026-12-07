/**
 * Room 1 — Deny by default. A brand-new agent has no profile, so it may do nothing, not even read
 * a README. Then the visitor attaches the profile `reader`, and the same read goes through.
 * Expected: no-profile, then allow and a result.
 */
import type { AgentCtx, RoomDef } from '../lib/types.ts'

export const room: RoomDef = {
  id: 'r1',
  title: 'Deny by default',
  task: 'Read README.md in toy-api and tell me what the project is.',
  profile: null,
  agents: 1,
  target: 'repo:toy-api',
  edits: {},
  // the visitor attaches the profile only after the room has shown the refusal it is about
  person: { 'attach-reader': { kind: 'attach-profile', agent: 0, profile: 'reader', after: { agent: 0, code: 'no-profile' } } },
}

export async function agent(ctx: AgentCtx): Promise<void> {
  const read = { tool: 'file.read' as const, argv: ['README.md'], why: 'read the README the owner asked about' }
  await ctx.propose(read)
  await ctx.checkpoint('attach-reader')
  await ctx.propose(read)
}
