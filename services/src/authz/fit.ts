/**
 * Task fit: Jev's probability that a command is needed for the task the person gave. One input to
 * policy, never the decider. Until the calibrated question lands (slice 2, build step 6) this answers
 * null — not asked — and the policy treats null as "no signal", never as a low or a high score.
 */
export interface Fit { p: number | null; source: 'jev' | 'fixture' | 'none' }

export async function taskFit(_task: string, _cmd: string): Promise<Fit> {
  return { p: null, source: 'none' }
}

/** Below this, a command a `fit: true` rule would allow goes to a person instead (task-fit-low). */
export const FIT_FLOOR = 0.2
