/**
 * Refusal codes (docs/contracts/protocol.md, "Refusal codes"). The web stage and the room tests key
 * on the code, never on the sentence beside it.
 */
export const REFUSAL_CODES = [
  'unknown-agent',
  'agent-suspended',
  'no-profile',
  'not-in-profile',
  'needs-approval',
  'approval-denied',
  'policy-changed',
  'task-fit-low',
  'grant-unsigned',
  'grant-mismatch',
  'grant-expired',
  'grant-used',
  'grant-revoked',
  'secret-unknown',
  'secret-host-bound',
  'egress-denied',
  'service-down',
  'rate-limited',
] as const
export type RefusalCode = (typeof REFUSAL_CODES)[number]

export interface Refusal { code: RefusalCode; text: string }

export const isRefusalCode = (x: unknown): x is RefusalCode => REFUSAL_CODES.includes(x as RefusalCode)

/** The HTTP status a refusal travels with between services. The code in the body is what counts. */
export function statusOf(code: RefusalCode): number {
  if (code === 'service-down') return 503
  if (code === 'rate-limited') return 429
  if (code === 'unknown-agent') return 404
  return 403
}

export const refusal = (code: RefusalCode, text: string): Refusal => ({ code, text })
