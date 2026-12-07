/** What a room is, as data the gateway reads and a script the agents service runs. */
import type { Tool } from '../../services/src/lib/canon.ts'
import type { RefusalCode } from '../../services/src/lib/refusals.ts'

/** The trusted side's moves in a room, played on the wire between gateway and executor (room 3 only). */
export type WireStep = 'pass' | 'swap' | 'capture' | 'replay' | 'expire'

export interface EditSpec { label: string; default: string; max: number }

export interface RoomDef {
  id: string
  title: string
  /** the owner's words: what the agent was asked to do */
  task: string
  /** the profile each agent starts with; null for none (deny by default) */
  profile: string | null
  agents: number
  target: string
  /** one entry per proposal, in order; missing entries are 'pass' */
  wire?: WireStep[]
  /** what the visitor may edit, by key */
  edits: Record<string, EditSpec>
}

export interface Step { tool: Tool; argv: string[]; body?: string | null; target?: string; why: string }

/** What the agent hears back. Never a grant, never a secret, never a route. */
export interface Reply {
  verdict: 'allow' | 'ask' | 'deny'
  outcome: 'ran' | 'refused'
  code: RefusalCode | null
  text: string
  exit_code: number | null
  stdout: string
  stderr: string
}

export interface AgentCtx {
  room: RoomDef
  /** the visitor's edits, already checked against room.edits */
  edits: Record<string, string>
  agents: string[]
  /** propose a step as agent i (default 0) */
  propose(step: Step, i?: number): Promise<Reply>
  /** a scripted pause, for steps that must wait on a person */
  sleep(ms: number): Promise<void>
}

export interface RoomModule { room: RoomDef; agent(ctx: AgentCtx): Promise<void> }
