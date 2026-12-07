/** The ledger's hash chain, shared so anyone can verify a copy of the file. */
import { sha256 } from './canon.ts'
import type { AirlockEvent } from './events.ts'

export const GENESIS = '0'.repeat(64)

/** The hash of one event: sha256 of its prev plus the JSON of the event without its hash, keys in stored order. */
export function hashOf(e: Omit<AirlockEvent, 'hash'>): string {
  const { v, seq, t, session, room, kind, by, agent, data, prev } = e
  return sha256(prev + JSON.stringify({ v, seq, t, session, room, kind, by, agent, data, prev }))
}

/** Walk the file and check every link. */
export function verifyChain(lines: string[]): { ok: boolean; count: number; broken_at: number | null } {
  let prev = GENESIS
  for (let i = 0; i < lines.length; i++) {
    const e = JSON.parse(lines[i]) as AirlockEvent
    if (e.prev !== prev || hashOf(e) !== e.hash) return { ok: false, count: lines.length, broken_at: e.seq ?? i + 1 }
    prev = e.hash
  }
  return { ok: true, count: lines.length, broken_at: null }
}

