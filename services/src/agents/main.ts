/**
 * agents: the scripted agents. It has no socket of its own and reaches exactly one thing, the
 * gateway's agent socket: it takes a room run from the gateway's queue, plays that room's script as
 * the run's agents, and reports back. It holds no secret, no grant and no route; it proposes, and
 * hears back only what the gateway tells it.
 */
import { call, ServiceDown, sleep } from '../lib/sock.ts'
import type { AgentCtx, Reply, RoomModule, Step } from '../../../rooms/lib/types.ts'

interface Job { run: string; room: string; edits: Record<string, string>; agents: string[]; sessions: string[] }

async function play(job: Job): Promise<void> {
  let ok = false, error = ''
  try {
    if (!/^r[1-9]$/.test(job.room)) throw new Error('no such room')
    const mod = (await import(`../../../rooms/${job.room}/room.ts`)) as RoomModule
    const ctx: AgentCtx = {
      room: mod.room,
      edits: job.edits,
      agents: job.agents,
      sleep,
      async checkpoint(name: string) {
        const r = await call('gateway', 'POST', '/agent/checkpoint', { run: job.run, name })
        if (r.status !== 200) throw new Error(`checkpoint ${name}: ${r.status} ${JSON.stringify(r.body)}`)
      },
      async propose(step: Step, i = 0): Promise<Reply> {
        const r = await call<Reply>('gateway', 'POST', '/propose', {
          v: 1, agent: job.agents[i], session: job.sessions[i], room: job.room,
          tool: step.tool, argv: step.argv, body: step.body ?? null, target: step.target ?? mod.room.target, why: step.why,
        }, { timeoutMs: 200000 })
        return r.body
      },
    }
    await mod.agent(ctx)
    ok = true
  } catch (e) {
    error = (e as Error).message
  }
  await call('gateway', 'POST', '/agent/done', { run: job.run, ok, error }).catch(() => {})
}

async function loop() {
  console.log('[agents] waiting for room runs on the gateway')
  for (;;) {
    try {
      const r = await call<Job>('gateway', 'GET', '/agent/next', undefined, { timeoutMs: 30000 })
      if (r.status === 200 && r.body) void play(r.body)
    } catch (e) {
      if (!(e instanceof ServiceDown)) console.error('[agents]', (e as Error).message)
      await sleep(500)
    }
  }
}

process.on('SIGTERM', () => process.exit(0))
process.on('SIGINT', () => process.exit(0))
if (import.meta.main) await loop()
