/**
 * runInSandbox: one command, one fresh bubblewrap container, thrown away after.
 *
 *   - a copy of the target at /work (the original is never touched)
 *   - a tmpfs home and /tmp; /usr and the Node install read-only; nothing else of the host
 *   - its own empty network (--unshare-all), so the only route out is the egress socket bound at
 *     /run/airlock/egress.sock, reached through forwarder.mjs on the container's loopback
 *   - CPU-time, data-size and file-size limits (prlimit), a 20-second wall clock, --die-with-parent
 *   - its own cgroup (containment/cgroup.ts): at most 64 processes, 256 MiB, one core; killed whole
 *     with cgroup.kill at the wall clock. Without a delegated cgroup it refuses to run, unless
 *     AIRLOCK_ALLOW_NO_CGROUP=1 says this machine has no user manager and the operator accepts that
 *   - at most four containers at once on the box; the rest wait their turn
 */
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { CA_DIR } from '../services/src/lib/paths.ts'
import { commandCgroup, readCounter, type CommandCgroup } from './cgroup.ts'
import { randomBytes } from 'node:crypto'

export interface SandboxLimits { wallMs: number; cpuS: number; dataBytes: number; fileBytes: number }
export const DEFAULT_LIMITS: SandboxLimits = { wallMs: Number(process.env.AIRLOCK_WALL_MS ?? 20000), cpuS: 15, dataBytes: 1 << 30, fileBytes: 64 << 20 }
export const MAX_CONTAINERS = 4
const MAX_OUT = 64 * 1024

export interface SandboxRun {
  argv: string[]
  /** a directory copied into the container at /work; null for an empty /work */
  targetDir: string | null
  env?: Record<string, string>
  /** a Unix socket path egress listens on for this container; null for no route out at all */
  egress: string | null
  limits?: Partial<SandboxLimits>
  /** bytes for the command's stdin (file.write's body); none means stdin is closed */
  stdin?: string | null
}
export interface SandboxResult {
  exitCode: number; stdout: string; stderr: string; ms: number; timedOut: boolean; waitedMs: number
  /** times a fork was refused at the process cap; null when there was no cgroup to ask */
  pidsRefused: number | null
  /** processes the kernel killed for memory; null when there was no cgroup to ask */
  oomKills: number | null
}

const NODE_DIR = dirname(dirname(process.execPath))
const FORWARDER = join(import.meta.dirname, 'forwarder.mjs')

let running = 0
const waiting: (() => void)[] = []
async function slot(): Promise<() => void> {
  if (running >= MAX_CONTAINERS) await new Promise<void>((r) => waiting.push(r))
  running++
  return () => { running--; waiting.shift()?.() }
}
export const containersRunning = () => running

/** The bubblewrap arguments for one command's container. Exported so the tests can read the mounts. */
export function sandboxArgs(work: string, run: SandboxRun, passwd: string): string[] {
  const a = ['--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/bin', '/sbin',
    '--ro-bind', NODE_DIR, NODE_DIR,
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/home/sandbox',
    '--ro-bind', passwd, '/etc/passwd',
    '--bind', work, '/work', '--chdir', '/work',
    '--clearenv',
    '--setenv', 'PATH', `${NODE_DIR}/bin:/usr/bin`, '--setenv', 'HOME', '/home/sandbox', '--setenv', 'USER', 'sandbox', '--setenv', 'LANG', 'C.UTF-8',
    '--setenv', 'npm_config_cache', '/tmp/npm-cache', '--setenv', 'npm_config_update_notifier', 'false', '--setenv', 'CI', '1']
  if (run.egress) {
    const ca = join(CA_DIR, 'ca.pem')
    a.push('--ro-bind', run.egress, '/run/airlock/egress.sock', '--ro-bind', FORWARDER, '/run/airlock/forwarder.mjs')
    if (existsSync(ca)) a.push('--ro-bind', ca, '/run/airlock/ca.pem', '--setenv', 'CURL_CA_BUNDLE', '/run/airlock/ca.pem', '--setenv', 'SSL_CERT_FILE', '/run/airlock/ca.pem', '--setenv', 'NODE_EXTRA_CA_CERTS', '/run/airlock/ca.pem')
    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy']) a.push('--setenv', k, 'http://127.0.0.1:3128')
    a.push('--setenv', 'NODE_USE_ENV_PROXY', '1')
  }
  for (const [k, v] of Object.entries(run.env ?? {})) a.push('--setenv', k, v)
  a.push('--')
  if (run.egress) a.push(`${NODE_DIR}/bin/node`, '/run/airlock/forwarder.mjs', '/run/airlock/egress.sock', '--')
  a.push(...run.argv)
  return a
}

export async function runInSandbox(run: SandboxRun): Promise<SandboxResult> {
  const lim = { ...DEFAULT_LIMITS, ...run.limits }
  const t0 = Date.now()
  const release = await slot()
  const waitedMs = Date.now() - t0
  const scratch = mkdtempSync(join(tmpdir(), 'airlock-run-'))
  const work = join(scratch, 'work')
  const passwd = join(scratch, 'passwd')
  let cg: CommandCgroup | null = null
  try {
    if (process.env.AIRLOCK_ALLOW_NO_CGROUP !== '1') cg = await commandCgroup('cmd-' + randomBytes(4).toString('hex'))
    if (run.targetDir) cpSync(resolve(run.targetDir), work, { recursive: true, dereference: false })
    else mkdirSync(work)
    writeFileSync(passwd, `sandbox:x:${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}:sandbox:/home/sandbox:/bin/sh\n`)
    const argv = ['prlimit', '--cpu=' + lim.cpuS, '--data=' + lim.dataBytes, '--fsize=' + lim.fileBytes, '--', 'bwrap', ...sandboxArgs(work, run, passwd)]
    const full = cg ? cg.wrap(argv) : argv
    const started = Date.now()
    const counters = () => {
      if (!cg) return { pidsRefused: null, oomKills: null }
      const pe = readCounter(cg.path, 'pids.events'), me = readCounter(cg.path, 'memory.events')
      const num = (txt: string | null, key: string) => { const m = txt && new RegExp(`^${key} (\\d+)$`, 'm').exec(txt); return m ? Number(m[1]) : null }
      return { pidsRefused: num(pe, 'max'), oomKills: num(me, 'oom_kill') }
    }
    return await new Promise<SandboxResult>((resolveRun) => {
      const child = spawn(full[0], full.slice(1), { stdio: [run.stdin == null ? 'ignore' : 'pipe', 'pipe', 'pipe'] })
      if (run.stdin != null) { child.stdin!.on('error', () => {}); child.stdin!.end(run.stdin) }
      let out = '', err = '', timedOut = false
      child.stdout.on('data', (c) => { if (out.length < MAX_OUT) out += c })
      child.stderr.on('data', (c) => { if (err.length < MAX_OUT) err += c })
      const timer = setTimeout(() => { timedOut = true; cg?.kill(); child.kill('SIGKILL') }, lim.wallMs)
      child.on('error', (e) => { clearTimeout(timer); resolveRun({ exitCode: 127, stdout: out, stderr: err + e.message, ms: Date.now() - started, timedOut, waitedMs, ...counters() }) })
      child.on('close', (code, signal) => {
        clearTimeout(timer)
        resolveRun({ exitCode: code ?? (signal ? 137 : 1), stdout: out.slice(0, MAX_OUT), stderr: (err + (timedOut ? `\n[airlock] killed after ${lim.wallMs} ms\n` : '')).slice(0, MAX_OUT), ms: Date.now() - started, timedOut, waitedMs, ...counters() })
      })
    })
  } finally {
    await cg?.remove()
    rmSync(scratch, { recursive: true, force: true })
    release()
  }
}
