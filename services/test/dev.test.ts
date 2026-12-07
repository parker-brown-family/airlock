/**
 * The deploy item from the milestone 2 order: `npm run dev:contained` runs the far box's stack under
 * systemd (Restart=always). When one service dies, the rest must stop and dev.ts exit non-zero, so
 * systemd restarts the whole stack rather than leaving it half up.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ROOT } from '../src/lib/paths.ts'

const children = (pid: number): { pid: number; args: string }[] => {
  try {
    return execFileSync('ps', ['-o', 'pid=,args=', '--ppid', String(pid)], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
      .map((l) => { const m = /^\s*(\d+)\s+(.*)$/.exec(l)!; return { pid: Number(m[1]), args: m[2] } })
  } catch { return [] }
}

test('dev.ts --contained: one service dies, the rest are stopped and dev.ts exits non-zero', async () => {
  const base = mkdtempSync(join(tmpdir(), 'airlock-d-'))
  const dev = spawn(process.execPath, [join(ROOT, 'services/src/dev.ts'), '--contained'], { env: { ...process.env, AIRLOCK_RUN: join(base, 'run'), AIRLOCK_DATA: base, AIRLOCK_JEV: 'replay' }, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  dev.stdout.on('data', (c) => { out += c })
  dev.stderr.on('data', (c) => { out += c })
  const exited = new Promise<number | null>((r) => dev.on('exit', (code) => r(code)))
  try {
    for (let i = 0; i < 300 && !out.includes('Airlock is up'); i++) await new Promise((r) => setTimeout(r, 100))
    assert.match(out, /Airlock is up/)
    const services = children(dev.pid!)
    assert.ok(services.length >= 10, `${services.length} service processes`)
    const monitor = services.find((s) => /launch\.ts monitor\b/.test(s.args))!
    process.kill(monitor.pid, 'SIGKILL')
    const code = await Promise.race([exited, new Promise<'still running'>((r) => setTimeout(() => r('still running'), 15000))])
    assert.notEqual(code, 'still running', 'dev.ts must not stay up with a service gone')
    assert.notEqual(code, 0)
    for (const s of services) assert.throws(() => process.kill(s.pid, 0), `${s.args} was stopped too`)
  } finally {
    if (dev.exitCode === null) { dev.kill('SIGTERM'); await exited }
    rmSync(base, { recursive: true, force: true })
  }
})
