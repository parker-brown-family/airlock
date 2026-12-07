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
let stopping = false
const stop = async (code: number) => {
  if (stopping) return
  stopping = true
  await stack.stop()
  process.exit(code)
}
process.on('SIGINT', () => void stop(0))
process.on('SIGTERM', () => void stop(0))
// a service that exits while the stack is meant to be up takes the whole stack down, non-zero, so the
// supervisor (systemd's Restart=always on the far box) starts it again whole rather than half up
for (const [svc, p] of stack.procs) {
  p.on('exit', (code, signal) => {
    if (stopping) return
    console.error(`[dev] ${svc} exited (${signal ?? code}); stopping the rest`)
    void stop(1)
  })
}
