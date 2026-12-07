/**
 * One room run, played in a process of its own. The agents service forks this for each job and sends
 * the job over IPC; this process never sees the dispatch key or any other job. It proposes as the
 * run's agents with their keys, reports the run done, and exits.
 */
import { call, sleep } from '../lib/sock.ts'
import type { AgentCtx, Reply, RoomModule, Step } from '../../../rooms/lib/types.ts'

export interface Job { run: string; room: string; edits: Record<string, string>; agents: string[]; sessions: string[]; keys: string[] }

const as = (job: Job, i = 0) => ({ headers: { 'x-airlock-agent-key': job.keys[i] } })

export async function play(job: Job): Promise<void> {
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
        const r = await call('gateway', 'POST', '/agent/checkpoint', { run: job.run, name }, as(job))
        if (r.status !== 200) throw new Error(`checkpoint ${name}: ${r.status} ${JSON.stringify(r.body)}`)
      },
      async propose(step: Step, i = 0): Promise<Reply> {
        const r = await call<Reply>('gateway', 'POST', '/propose', {
          v: 1, agent: job.agents[i], session: job.sessions[i], room: job.room,
          tool: step.tool, argv: step.argv, body: step.body ?? null, target: step.target ?? mod.room.target, why: step.why,
        }, { timeoutMs: 200000, ...as(job, i) })
        return r.body
      },
    }
    await mod.agent(ctx)
    ok = true
  } catch (e) {
    error = (e as Error).message
  }
  await call('gateway', 'POST', '/agent/done', { run: job.run, ok, error }, as(job))
}

if (import.meta.main) {
  process.once('message', (job: Job) => {
    play(job).then(() => process.exit(0), () => process.exit(1))
  })
}
