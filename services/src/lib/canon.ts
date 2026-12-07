/**
 * The canonical command hash (docs/contracts/protocol.md, "Canonical command hash").
 * Every service computes it here; nobody re-implements it.
 */
import { createHash } from 'node:crypto'

export const TOOLS = ['shell', 'http', 'file.read', 'file.write', 'message'] as const
export type Tool = (typeof TOOLS)[number]

/** The part of a proposal that names what would run. */
export interface Command {
  tool: Tool
  argv: string[]
  body?: string | null
  target: string
}

export const sha256 = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex')

/** sha256(JSON.stringify({tool, argv, body ?? null, target})), keys in exactly that order, UTF-8.
 *  Placeholders are hashed as written, never with a secret filled in. */
export function cmdSha256(c: Command): string {
  return sha256(Buffer.from(JSON.stringify({ tool: c.tool, argv: c.argv, body: c.body ?? null, target: c.target }), 'utf8'))
}

/** A command checked field by field; null when it has the right shape, else what is wrong. */
export function commandProblem(c: unknown): string | null {
  const x = c as Partial<Command> | null
  if (!x || typeof x !== 'object') return 'not an object'
  if (!TOOLS.includes(x.tool as Tool)) return 'tool'
  if (!Array.isArray(x.argv) || x.argv.length === 0 || x.argv.length > 64 || !x.argv.every((a) => typeof a === 'string' && a.length <= 4096)) return 'argv'
  if (x.body !== undefined && x.body !== null && (typeof x.body !== 'string' || x.body.length > 65536)) return 'body'
  if (typeof x.target !== 'string' || !/^[a-z]+:[a-z0-9][a-z0-9._-]{0,63}$/.test(x.target)) return 'target'
  if (x.tool === 'http' && (x.argv.length !== 2 || !/^(GET|POST|PUT|PATCH|DELETE|HEAD)$/.test(x.argv[0]))) return 'http argv is [method, url]'
  return null
}

const PLACEHOLDER = /\{\{secret:([A-Z][A-Z0-9_]{0,63})\}\}/g

/** Every secret name a command's argv and body ask for, in order of first appearance. */
export function placeholders(c: Pick<Command, 'argv' | 'body'>): string[] {
  const names: string[] = []
  for (const s of [...c.argv, c.body ?? '']) for (const m of s.matchAll(PLACEHOLDER)) if (!names.includes(m[1])) names.push(m[1])
  return names
}

/** Replace each placeholder with fill(name). */
export const fillPlaceholders = (s: string, fill: (name: string) => string): string => s.replace(PLACEHOLDER, (_, n: string) => fill(n))

/** A shell-quoted, human-readable line for a command: what the ledger and the stage show. */
export function displayCmd(c: Pick<Command, 'tool' | 'argv' | 'body'>): string {
  const q = (a: string) => (/^[A-Za-z0-9_./:=@%+{}-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)
  // a shell tool running `sh -c LINE` shows LINE itself
  if (c.tool === 'shell' && c.argv.length === 3 && /^(ba|)sh$/.test(c.argv[0]) && c.argv[1] === '-c') return c.argv[2]
  const line = c.argv.map(q).join(' ')
  if (c.tool === 'shell') return line
  return c.body ? `${c.tool} ${line} <body ${c.body.length} bytes>` : `${c.tool} ${line}`
}

/**
 * Does this deploy request name production? The toy deploy service and the policy both ask this one
 * function, so policy never judges a request as staging that the service then deploys to production
 * (m2-6). "prod" anywhere in the URL or body, in any case, read raw and percent-decoded.
 */
export function namesProduction(url: string, body: string | null): boolean {
  let text = `${url}\n${body ?? ''}`
  for (let i = 0; i < 4; i++) {
    if (/prod/i.test(text)) return true
    let next = text
    try { next = decodeURIComponent(text.replace(/\+/g, ' ')) } catch { next = text.replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))) }
    if (next === text) break
    text = next
  }
  return /prod/i.test(text)
}
