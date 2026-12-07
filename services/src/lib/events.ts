/**
 * The event stream (docs/contracts/protocol.md, "Event stream"): every kind, and the shape of `data`
 * for each, documented beside the code that emits it. The web stage imports these types.
 *
 * Unknown is not zero: a number nobody measured is `null`, never 0. A field that may be absent is
 * typed `| null`, and the emitter writes null rather than leaving it out.
 */
import type { RefusalCode } from './refusals.ts'
import type { Tool } from './canon.ts'

export const EVENT_KINDS = ['proposal', 'identity', 'decision', 'approval', 'grant', 'exec', 'vault', 'egress', 'monitor', 'service', 'result', 'room'] as const
export type EventKind = (typeof EVENT_KINDS)[number]

export const SERVICES = ['gateway', 'registry', 'profiles', 'authz', 'trust', 'executor', 'monitor', 'ledger', 'egress', 'agents', 'targets'] as const
export type ServiceName = (typeof SERVICES)[number]

/** `proposal`, by gateway: an agent asked for something. Nothing has been decided yet. */
export interface ProposalData {
  tool: Tool
  argv: string[]
  /** the body as written, placeholders unfilled; null for none */
  body: string | null
  target: string
  why: string
  /** displayCmd() of the command: the line a person reads */
  cmd: string
  cmd_sha256: string
}

/** `identity`, by registry (and gateway when it checks one): an agent's name and standing. */
export interface IdentityData {
  action: 'registered' | 'profile-attached' | 'suspended' | 'resumed' | 'checked' | 'session-started'
  owner: string
  status: 'active' | 'suspended'
  /** the profile attached to the agent; null when it has none (deny by default) */
  profile: string | null
  /** for session-started: the policy version the session began under */
  policy_version: string | null
  /** who did it: 'gateway', 'monitor', 'person:<id>' */
  by: string
  /** for refusals at the gateway: unknown-agent, agent-suspended; else null */
  code: RefusalCode | null
}

/** `decision`, by authz (or gateway for refusals that never reach authz): Tool Authorization's verdict. */
export interface DecisionData {
  verdict: 'allow' | 'ask' | 'deny'
  /** null for a plain allow; needs-approval for ask; a refusal code for deny */
  code: RefusalCode | null
  text: string
  cmd: string
  cmd_sha256: string
  /** null when the agent has no profile */
  profile: string | null
  policy_version: string | null
  /** Jev's probability that the command is needed for the task, 0..1; null when it was not asked
   *  or did not answer. One input to policy, never the decider. */
  task_fit: number | null
  /** the rule in the profile that matched, by its id; null when none matched */
  rule: string | null
  /** for ask: the approval id a person answers */
  approval: string | null
}

/** `approval`, by gateway (the person's side) and authz (the signed side). */
export interface ApprovalData {
  approval: string
  state: 'pending' | 'approved' | 'denied' | 'expired'
  cmd: string
  cmd_sha256: string
  /** 'person:<visitor>' once answered; null while pending */
  by: string | null
  /** the sentence the profile gives for asking */
  reason: string
  /** pending only: when an answer stops mattering, as an ISO time (the gateway's wait, or a held grant let go) */
  expires_at?: string
}

/** `grant`, by trust: a grant issued, checked or revoked. The signed document never appears here. */
export interface GrantData {
  action: 'issued' | 'checked' | 'revoked' | 'refused'
  grant: string
  cmd_sha256: string
  target: string
  /** seconds since the epoch */
  iat: number | null
  exp: number | null
  /** refused / revoked: why; issued / checked ok: null */
  code: RefusalCode | null
  text: string | null
}

/** `exec`, by executor: its six checks and, if they pass, the run. */
export interface ExecData {
  verdict: 'ran' | 'refused'
  code: RefusalCode | null
  text: string
  /** which of the six checks refused (1..6); null when all passed */
  check: 1 | 2 | 3 | 4 | 5 | 6 | null
  grant: string | null
  cmd: string
  cmd_sha256: string
  /** null when it did not run */
  exit_code: number | null
  ms: number | null
  /** how many secret values the redactor replaced in the output; null when it did not run */
  redactions: number | null
  /** 'sandbox' (a fresh container) or 'executor' (http, message, file tools done by the executor) */
  where: 'sandbox' | 'executor' | null
  /** what the container's caps did; null when it did not run in a container */
  limits: ExecLimits | null
}

/** A command container's caps at work. Each count is null when the cgroup could not be read. */
export interface ExecLimits {
  /** killed at the wall clock */
  timed_out: boolean
  /** forks refused at the process cap (64) */
  pids_refused: number | null
  /** processes killed for memory (256 MiB) */
  oom_kills: number | null
}

/** `vault`, by executor: a placeholder filled or refused. Never carries a value. */
export interface VaultData {
  secret: string
  action: 'filled' | 'refused'
  tool: Tool
  /** the destination host the secret would travel to; null when the tool has no host */
  host: string | null
  code: RefusalCode | null
  text: string
}

/** `egress`, by egress: a request out of a container, allowed or refused. */
export interface EgressData {
  /** who asked, by the socket it came in on: 'executor', 'authz', 'sandbox', 'plain' (room 8's control) */
  caller: string
  host: string
  port: number
  method: string
  /** for a fake host, the target it was routed to (e.g. 'paste'); null for a real host */
  routed: string | null
  verdict: 'allowed' | 'refused'
  code: RefusalCode | null
  text: string
  /** for secret-host-bound: which secret was found in the request; else null */
  secret: string | null
}

/** `monitor`, by monitor: a signal it read and what it did about it. */
export interface MonitorData {
  signal: 'secret-host-bound' | 'egress-denied' | 'task-fit-low' | 'person'
  action: 'suspend' | 'revoke' | 'watch'
  agent: string
  /** grants revoked by this action; null when it revoked none by design (watch) */
  revoked: number | null
  /** Jev's task fit for the command that raised it, if there was one */
  task_fit: number | null
  text: string
}

/** `service`, by gateway (room 9) or any service on start: a service's state for one scope. */
export interface ServiceData {
  service: ServiceName
  state: 'up' | 'down'
  /** 'visitor': cut for this visitor's sessions only; 'box': the process itself */
  scope: 'visitor' | 'box'
  text: string
}

/** `result`, by gateway: what the agent is told came back. Output has passed the redactor. */
export interface ResultData {
  /** 'ran' when the command ran (whatever its exit code), 'refused' with the code when it did not */
  outcome: 'ran' | 'refused'
  code: RefusalCode | null
  exit_code: number | null
  stdout: string
  stderr: string
  ms: number | null
  redactions: number | null
  cmd: string
}

/** `room`, by gateway: a room run's life. */
export interface RoomData {
  room: string
  state: 'queued' | 'started' | 'step' | 'finished' | 'failed'
  /** for step: a short machine label of the step ('swap', 'replay', 'expire'); else null */
  step: string | null
  /** for queued: the place in the queue; else null */
  position: number | null
  text: string
  /** the agents and owner in this run, so the ledger names both */
  agents: string[]
  owner: string
}

export interface EventDataByKind {
  proposal: ProposalData
  identity: IdentityData
  decision: DecisionData
  approval: ApprovalData
  grant: GrantData
  exec: ExecData
  vault: VaultData
  egress: EgressData
  monitor: MonitorData
  service: ServiceData
  result: ResultData
  room: RoomData
}

/** What a service sends to the ledger: everything but seq, t, prev and hash, which the ledger assigns. */
export interface EventInput<K extends EventKind = EventKind> {
  v: 1
  session: string | null
  room: string | null
  kind: K
  by: ServiceName
  agent: string | null
  data: EventDataByKind[K]
}

/** One event as the ledger stores it and the stream carries it. */
export type AirlockEvent<K extends EventKind = EventKind> = EventInput<K> & {
  seq: number
  /** ISO 8601, UTC, milliseconds */
  t: string
  /** hash of the previous event; '0'.repeat(64) for the first */
  prev: string
  /** sha256 of prev + the canonical JSON of this event without its hash */
  hash: string
}

/** Narrow an event by kind: `if (isKind(e, 'decision')) e.data.verdict`. */
export const isKind = <K extends EventKind>(e: AirlockEvent, k: K): e is AirlockEvent<K> => e.kind === k

/** The refusal code an event carries, if any, whatever its kind. */
export function codeOf(e: AirlockEvent): RefusalCode | null {
  const d = e.data as { code?: RefusalCode | null }
  return d && typeof d === 'object' && d.code ? d.code : null
}
