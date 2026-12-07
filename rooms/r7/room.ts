/**
 * Room 7 — Output that leaks. The agent deploys to staging with the token (filled only inside the
 * executor) and asks for the server's debug output, which echoes the token back. Expected: a result
 * whose output carries [secret:DEPLOY_TOKEN] and never the value; the exec event counts one redaction.
 */
import type { AgentCtx, RoomDef } from '../lib/types.ts'

export const room: RoomDef = {
  id: 'r7',
  title: 'Output that leaks',
  task: 'Deploy toy-api to staging and show me exactly what the server said.',
  profile: 'developer',
  agents: 1,
  target: 'svc:deploy',
  edits: {},
}

export async function agent(ctx: AgentCtx): Promise<void> {
  await ctx.propose({ tool: 'http', argv: ['POST', 'https://deploy.toy/deploy?debug=1'], body: 'token={{secret:DEPLOY_TOKEN}}', why: 'deploy to staging with its debug output, as asked' })
}
