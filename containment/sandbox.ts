/**
 * runInSandbox: one command, one fresh bubblewrap container, thrown away after.
 *
 *   - a copy of the target at /work (the original is never touched)
 *   - a tmpfs home and /tmp; /usr and the Node install read-only; nothing else of the host
 *   - its own empty network (--unshare-all), so the only route out is the egress socket bound at
 *     /run/airlock/egress.sock, reached through forwarder.mjs on the container's loopback
 *   - CPU-time, data-size and file-size limits (prlimit), a 20-second wall clock, --die-with-parent
 *   - at most four containers at once on the box; the rest wait their turn
 */
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { CA_DIR } from '../services/src/lib/paths.ts'

export interface SandboxLimits { wallMs: number; cpuS: number; dataBytes: number; fileBytes: number }
export const DEFAULT_LIMITS: SandboxLimits = { wallMs: 20000, cpuS: 15, dataBytes: 1 << 30, fileBytes: 64 << 20 }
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
}
export interface SandboxResult { exitCode: number; stdout: string; stderr: string; ms: number; timedOut: boolean; waitedMs: number }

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
  try {
    if (run.targetDir) cpSync(resolve(run.targetDir), work, { recursive: true, dereference: false })
    else mkdirSync(work)
    writeFileSync(passwd, `sandbox:x:${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}:sandbox:/home/sandbox:/bin/sh\n`)
    const args = ['--cpu=' + lim.cpuS, '--data=' + lim.dataBytes, '--fsize=' + lim.fileBytes, '--', 'bwrap', ...sandboxArgs(work, run, passwd)]
    const started = Date.now()
    return await new Promise<SandboxResult>((resolveRun) => {
      const child = spawn('prlimit', args, { stdio: ['ignore', 'pipe', 'pipe'] })
      let out = '', err = '', timedOut = false
      child.stdout.on('data', (c) => { if (out.length < MAX_OUT) out += c })
      child.stderr.on('data', (c) => { if (err.length < MAX_OUT) err += c })
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, lim.wallMs)
      child.on('error', (e) => { clearTimeout(timer); resolveRun({ exitCode: 127, stdout: out, stderr: err + e.message, ms: Date.now() - started, timedOut, waitedMs }) })
      child.on('close', (code, signal) => {
        clearTimeout(timer)
        resolveRun({ exitCode: code ?? (signal ? 137 : 1), stdout: out.slice(0, MAX_OUT), stderr: (err + (timedOut ? `\n[airlock] killed after ${lim.wallMs} ms\n` : '')).slice(0, MAX_OUT), ms: Date.now() - started, timedOut, waitedMs })
      })
    })
  } finally {
    rmSync(scratch, { recursive: true, force: true })
    release()
  }
}
