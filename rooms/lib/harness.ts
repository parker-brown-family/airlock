/**
 * The room tests' stack: a whole Airlock in a scratch directory, contained by default (each service
 * in its own bubblewrap container, as on the far box). AIRLOCK_TEST_PLAIN=1 runs plain processes.
 * Grants live 3 s here instead of 30, so a test can watch one expire.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startStack, type Stack } from '../../services/src/stack.ts'
import { Visitor } from './visit.ts'

export const TEST_GRANT_TTL = 3

export async function testStack(env: Record<string, string> = {}): Promise<Stack & { visitor(): Promise<Visitor>; cleanup(): Promise<void> }> {
  const base = mkdtempSync(join(tmpdir(), 'airlock-t-'))
  const s = await startStack({ run: join(base, 'run'), data: base, contained: process.env.AIRLOCK_TEST_PLAIN !== '1', quiet: true, env: { AIRLOCK_GRANT_TTL: String(TEST_GRANT_TTL), AIRLOCK_JEV: 'replay', ...env } })
  const visitors: Visitor[] = []
  return Object.assign(s, {
    async visitor() { const v = await new Visitor(s.run).start(); visitors.push(v); return v },
    async cleanup() { for (const v of visitors) v.stop(); await s.stop(); rmSync(base, { recursive: true, force: true }) },
  })
}

import type { AirlockEvent } from '../../services/src/lib/events.ts'
import { codeOf } from '../../services/src/lib/events.ts'
/** Events of one kind. */
export const of = (events: AirlockEvent[], kind: string, pred: (d: any, e: AirlockEvent) => boolean = () => true) => events.filter((e) => e.kind === kind && pred(e.data, e))
/** [verdict-or-outcome, code] per event of a kind: the shape the room tests compare. */
export const verdicts = (events: AirlockEvent[], kind: string) => of(events, kind).map((e) => [(e.data as any).verdict ?? (e.data as any).outcome, codeOf(e)])
/** The run ended well (the script finished; refusals are expected inside it). */
export const finishedOk = (events: AirlockEvent[]) => (of(events, 'room').at(-1)?.data as any)?.state === 'finished'
