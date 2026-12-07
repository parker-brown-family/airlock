/**
 * profiles: policy as data (policy/profiles.json), read fresh on every request so an edit to the
 * file moves the policy version for real. A visitor's tightening (room 5) is an overlay for that
 * owner only, with its own version suffix; it never reaches another visitor.
 */
import { Hono } from 'hono'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { POLICY } from '../lib/paths.ts'
import { startService } from '../lib/sock.ts'

export interface Rule { id: string; tool: string; cmd?: string; host?: string; hosts?: string[]; verdict: 'allow' | 'ask' | 'deny'; reason?: string; fit?: boolean
  /** matches only an http request that names production (lib/canon.ts namesProduction), the test the toy deploy service itself uses */
  production?: boolean }
interface PolicyFile { policy_version: string; profiles: Record<string, { rules: Rule[] }> }

const load = (): PolicyFile => JSON.parse(readFileSync(join(POLICY, 'profiles.json'), 'utf8'))

/** owner -> profile -> rules put in front of the file's rules, and how many times the owner changed them */
const overlays = new Map<string, { n: number; rules: Record<string, Rule[]> }>()

function versionFor(owner: string | undefined, base: string): string {
  const o = owner ? overlays.get(owner) : undefined
  return o ? `${base}+${o.n}` : base
}

const app = new Hono()

app.get('/version', (c) => c.json({ policy_version: versionFor(c.req.query('owner'), load().policy_version) }))

app.get('/profiles/:name', (c) => {
  const p = load()
  const name = c.req.param('name')
  const prof = p.profiles[name]
  if (!prof) return c.json({ error: 'no such profile' }, 404)
  const owner = c.req.query('owner')
  const extra = (owner && overlays.get(owner)?.rules[name]) || []
  return c.json({ profile: name, rules: [...extra, ...prof.rules], policy_version: versionFor(owner, p.policy_version) })
})

/** Tighten (or loosen) one profile for one owner: { owner, profile, rules } */
app.post('/overlays', async (c) => {
  const b = await c.req.json().catch(() => null)
  if (!b || typeof b.owner !== 'string' || typeof b.profile !== 'string' || !Array.isArray(b.rules)) return c.json({ error: 'owner, profile, rules' }, 400)
  const o = overlays.get(b.owner) ?? { n: 0, rules: {} }
  o.n++
  o.rules[b.profile] = b.rules as Rule[]
  overlays.set(b.owner, o)
  return c.json({ policy_version: versionFor(b.owner, load().policy_version) })
})

/** Drop one owner's overlay: { owner } */
app.post('/overlays/reset', async (c) => {
  const b = await c.req.json().catch(() => null)
  if (!b || typeof b.owner !== 'string') return c.json({ error: 'owner' }, 400)
  overlays.delete(b.owner)
  return c.json({ policy_version: load().policy_version })
})

app.get('/health', (c) => c.json({ ok: true, policy_version: load().policy_version }))

if (import.meta.main) await startService('profiles', app)
