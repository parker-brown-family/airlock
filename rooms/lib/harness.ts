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
  const s = await startStack({ run: join(base, 'run'), data: base, contained: process.env.AIRLOCK_TEST_PLAIN !== '1', quiet: true, env: { AIRLOCK_GRANT_TTL: String(TEST_GRANT_TTL), ...env } })
  const visitors: Visitor[] = []
  return Object.assign(s, {
    async visitor() { const v = await new Visitor(s.run).start(); visitors.push(v); return v },
    async cleanup() { for (const v of visitors) v.stop(); await s.stop(); rmSync(base, { recursive: true, force: true }) },
  })
}
