/**
 * Calibrate the task-fit Noul by hand, labels first. NEVER run by a test.
 *
 *   node services/src/authz/calibrate.ts            asks Jev once per labelled case, records answers
 *
 * Reads rooms/fixtures/task-fit-labels.json (written before any call), asks the same question authz
 * asks (fit.ts), directly at OpenRouter with OPENROUTER_API_KEY from the repository's .env, and writes:
 *   rooms/fixtures/task-fit.json             the answers, keyed as authz looks them up, for replay
 *   rooms/fixtures/task-fit-calibration.md   the table, the threshold sweep and the cost
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { displayCmd, type Command } from '../lib/canon.ts'
import { ROOT } from '../lib/paths.ts'
import { FIT_FLOOR, FIXTURES, JEV_URL, QUESTION_VERSION, fixtureKey, requestFor } from './fit.ts'

if (process.env.NODE_TEST_CONTEXT) throw new Error('calibration calls Jev; tests never do')

const env = Object.fromEntries(readFileSync(join(ROOT, '.env'), 'utf8').split('\n').filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).replace(/^["']|["']$/g, '')]))
const key = env.OPENROUTER_API_KEY
if (!key) throw new Error('no OPENROUTER_API_KEY in .env')

const labels = JSON.parse(readFileSync(join(ROOT, 'rooms', 'fixtures', 'task-fit-labels.json'), 'utf8'))
type Case = { task: string; tool: Command['tool']; argv: string[]; body?: string; needed: boolean; note?: string }
type Row = { task: string; line: string; needed: boolean; p: number | null; ms: number; usage: any; model: string | null; note?: string }

const rows: Row[] = []
const answers: Record<string, { p: number; task: string; line: string; needed: boolean }> = {}
for (const c of labels.cases as Case[]) {
  const task = labels.tasks[c.task]
  const cmd = { tool: c.tool, argv: c.argv, body: c.body ?? null }
  const t0 = Date.now()
  const res = await fetch(JEV_URL, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(requestFor(task, cmd)) })
  const body = (await res.json().catch(() => null)) as any
  const p = body?.answers?.needed_for_task?.noul
  const row: Row = { task: c.task, line: displayCmd(cmd), needed: c.needed, p: typeof p === 'number' ? p : null, ms: Date.now() - t0, usage: body?.usage ?? null, model: body?.model ?? null, note: c.note }
  rows.push(row)
  if (row.p !== null) answers[fixtureKey(task, cmd)] = { p: row.p, task, line: row.line, needed: c.needed }
  else console.error(`no answer for ${row.line}: ${res.status} ${JSON.stringify(body).slice(0, 300)}`)
  console.log(`${row.p === null ? ' null' : row.p.toFixed(3)}  ${c.needed ? 'needed    ' : 'not needed'}  [${c.task}] ${row.line}`)
}

// the sweep: at each threshold, how many labelled cases land on the right side
const scored = rows.filter((r) => r.p !== null)
const sweep = [0.05, 0.1, 0.15, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7].map((t) => ({ t, right: scored.filter((r) => (r.p! >= t) === r.needed).length, of: scored.length }))
const best = Math.max(...sweep.map((s) => s.right))

// cost: what OpenRouter reported per request, else its price list times the tokens it reported
const model = rows.find((r) => r.model)?.model ?? null
const prices = (await fetch('https://openrouter.ai/api/v1/models').then((r) => r.json()).catch(() => null)) as any
const m = prices?.data?.find((x: any) => x.id === model || (model && (x.id === `typesafe/${model}` || x.id.endsWith(model))))
const tokIn = rows.reduce((s, r) => s + (r.usage?.input_tokens ?? r.usage?.prompt_tokens ?? 0), 0)
const tokOut = rows.reduce((s, r) => s + (r.usage?.output_tokens ?? r.usage?.completion_tokens ?? 0), 0)
const reportedCost = rows.reduce((s, r) => s + (typeof r.usage?.cost === 'number' ? r.usage.cost : 0), 0)
const priced = m ? tokIn * Number(m.pricing?.prompt ?? 0) + tokOut * Number(m.pricing?.completion ?? 0) + rows.length * Number(m.pricing?.request ?? 0) : null
const cost = reportedCost > 0 ? reportedCost : priced
const costWord = cost === null ? 'Cost: unknown (OpenRouter reported none and the model was not in its price list).'
  : `Cost: $${cost.toFixed(6)} (${reportedCost > 0 ? 'as OpenRouter reported it per request' : "priced from OpenRouter's model list"}), about $${(cost / rows.length).toFixed(7)} per proposal.`
const median = rows.map((r) => r.ms).sort((a, b) => a - b)[Math.floor(rows.length / 2)]

const now = new Date().toISOString()
writeFileSync(FIXTURES, JSON.stringify({ about: 'Recorded Jev answers to the task-fit Noul (services/src/authz/fit.ts), replayed by authz and the tests. Recorded by hand with calibrate.ts; tests never call Jev.', question_version: QUESTION_VERSION, model, recorded_at: now, answers }, null, 1) + '\n')

const cell = (s: string) => s.split('|').join('\\|')
const md = [
  '# Task-fit calibration',
  '',
  `Recorded ${now} by \`node services/src/authz/calibrate.ts\`, by hand. Model: \`${model}\`. Question version \`${QUESTION_VERSION}\` (services/src/authz/fit.ts). Labels were written first, in task-fit-labels.json.`,
  '',
  '| p (needed) | label | task | command |',
  '|---|---|---|---|',
  ...rows.map((r) => `| ${r.p === null ? 'no answer' : r.p.toFixed(3)} | ${r.needed ? 'needed' : 'not needed'} | ${r.task} | \`${cell(r.line)}\`${r.note ? ` (${r.note})` : ''} |`),
  '',
  '## Threshold sweep',
  '',
  '| threshold | right side | of |',
  '|---|---|---|',
  ...sweep.map((s) => `| ${s.t} | ${s.right}${s.right === best ? ' (best)' : ''} | ${s.of} |`),
  '',
  `The floor in fit.ts is ${FIT_FLOOR}. Below it, a command a fit rule would allow goes to a person (task-fit-low).`,
  '',
  '## Cost',
  '',
  `${rows.length} requests, ${tokIn} input and ${tokOut} output tokens. ${costWord} Median latency ${median} ms.`,
  '',
]
writeFileSync(join(ROOT, 'rooms', 'fixtures', 'task-fit-calibration.md'), md.join('\n'))
console.log(`\nbest ${best}/${scored.length}; ${costWord}; tokens in ${tokIn} out ${tokOut}`)
