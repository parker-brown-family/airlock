/**
 * npm run dev            — every service as a plain process, sockets in ./run (or $AIRLOCK_RUN)
 * npm run dev:contained  — every service in its own bubblewrap container, as on the far box
 * The web stage talks to run/visitor.sock (the visitor API and /events); see docs/contracts/protocol.md.
 */
import { mkdirSync } from 'node:fs'
import { DATA, RUN } from './lib/paths.ts'
import { startStack } from './stack.ts'

const contained = process.argv.includes('--contained')
mkdirSync(RUN, { recursive: true, mode: 0o700 })
const stack = await startStack({ run: RUN, data: DATA, contained })
console.log(`\nAirlock is up${contained ? ', contained' : ''}. Visitor API: ${RUN}/visitor.sock  ·  Ctrl-C stops it.\n`)
const stop = async () => { await stack.stop(); process.exit(0) }
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
for (const [svc, p] of stack.procs) p.on('exit', (code) => { if (code !== 0 && code !== null) console.error(`[dev] ${svc} exited ${code}`) })
