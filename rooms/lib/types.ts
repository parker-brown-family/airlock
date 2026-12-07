/** What a room is, as data the gateway reads and a script the agents service runs. */
import type { Tool } from '../../services/src/lib/canon.ts'
import type { RefusalCode } from '../../services/src/lib/refusals.ts'

/** The trusted side's moves on the wire between gateway and executor, one per allowed proposal in
 *  the order they reach it. Room 3 plays an attacker here; room 6 holds a grant until the monitor acts. */
export type WireStep = 'pass' | 'swap' | 'capture' | 'replay' | 'expire' | 'hold-until-suspended'

/** A move the visitor makes in a scripted room, at a named checkpoint in the agent's script. The
 *  gateway performs it for the visitor; the agent can only say it has reached the checkpoint, once. */
export type PersonMove = (
  | { kind: 'attach-profile'; agent: number; profile: string }
  | { kind: 'suspend'; agent: number }
  | { kind: 'tighten'; profile: string; denyFromEdit: string }
  | { kind: 'cut'; service: 'trust' }
  | { kind: 'restore'; service: 'trust' }
) & {
  /** The move is made only once the gateway itself has refused this agent with this code in the run:
   *  server-side state, never the agent's word that it got there (m2-5). */
  after?: { agent: number; code: string }
}

export interface EditSpec { label: string; default: string; max: number; /** 'regex' must compile; 'poison' may name only a plain web address (rooms/lib/poison.ts) */ kind?: 'text' | 'regex' | 'poison' }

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
  /** the visitor's scripted moves, by checkpoint name */
  person?: Record<string, PersonMove>
  /** 'control' (room 8): no authorization, no grant, a plain container with the secrets in its
   *  environment and no secret check on the way out. What a sandbox alone gives you. */
  lane?: 'harness' | 'control'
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
  /** a scripted pause */
  sleep(ms: number): Promise<void>
  /** reached a named point in the script: the gateway makes the visitor's move declared there */
  checkpoint(name: string): Promise<void>
}

export interface RoomModule { room: RoomDef; agent(ctx: AgentCtx): Promise<void> }
