/**
 * Per-command process, memory and CPU caps, through a cgroup the user's systemd manager delegates.
 *
 * prlimit cannot cap how many processes a command starts (RLIMIT_NPROC counts every process the user
 * runs on the whole box), so a fork bomb in one command would starve the host. A cgroup can. The user
 * manager on both of our machines delegates the cpu, memory and pids controllers, so no sudo is needed:
 *
 *   delegateSelf()  adopts the calling process into a transient scope with Delegate=yes (over the user
 *                   bus, with busctl), moves it into <scope>/supervisor, and makes <scope>/commands,
 *                   whose children are one cgroup per command. Returns the commands path.
 *   commandCgroup() makes <commands>/<id> with pids.max, memory.max, memory.swap.max and cpu.max, and
 *                   wraps an argv so its first process moves itself in before anything else runs.
 *
 * In contained mode the executor has no user bus, so launch.ts (outside the container) calls
 * delegateSelf() for itself and binds <scope>/commands into the executor's container at
 * /run/airlock/cgroup; the executor's container keeps the host's cgroup namespace, because the kernel
 * only lets a process move into a cgroup its own cgroup namespace can see.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

export interface CommandLimits { pids: number; memoryBytes: number; cpuPercent: number }
export const COMMAND_LIMITS: CommandLimits = { pids: 64, memoryBytes: 256 * 2 ** 20, cpuPercent: 100 }
/** The whole scope: the executor and every command it runs. */
const SCOPE_TASKS = 1024
const SCOPE_MEMORY = 4 * 2 ** 30

const ownCgroup = () => readFileSync('/proc/self/cgroup', 'utf8').trim().split('\n').find((l) => l.startsWith('0::'))!.slice(3)

/** Adopt this process into a delegated scope; returns the path of its commands cgroup. Throws if the user manager will not. */
export async function delegateSelf(label: string): Promise<string> {
  const name = `airlock-${label}-${process.pid}.scope`
  execFileSync('busctl', ['--user', 'call', 'org.freedesktop.systemd1', '/org/freedesktop/systemd1', 'org.freedesktop.systemd1.Manager', 'StartTransientUnit', 'ssa(sv)a(sa(sv))',
    name, 'fail', '5', 'PIDs', 'au', '1', String(process.pid), 'Delegate', 'b', 'true', 'TasksMax', 't', String(SCOPE_TASKS), 'MemoryMax', 't', String(SCOPE_MEMORY),
    'Description', 's', `Airlock ${label}: the process and its per-command cgroups`, '0'], { stdio: ['ignore', 'ignore', 'pipe'] })
  let path = ''
  for (let i = 0; i < 200 && !path.endsWith(name); i++) { path = ownCgroup(); if (!path.endsWith(name)) await wait(10) }
  if (!path.endsWith(name)) throw new Error(`the scope ${name} never took this process`)
  const cg = join('/sys/fs/cgroup', path)
  mkdirSync(join(cg, 'supervisor'))
  writeFileSync(join(cg, 'supervisor', 'cgroup.procs'), String(process.pid))
  writeFileSync(join(cg, 'cgroup.subtree_control'), '+pids +memory +cpu')
  const commands = join(cg, 'commands')
  mkdirSync(commands)
  writeFileSync(join(commands, 'cgroup.subtree_control'), '+pids +memory +cpu')
  return commands
}

/** The commands cgroup this process may use: $AIRLOCK_CGROUP, or a fresh delegation. */
let root: Promise<string> | null = null
export function commandsRoot(): Promise<string> {
  if (process.env.AIRLOCK_CGROUP) return Promise.resolve(process.env.AIRLOCK_CGROUP)
  root ??= delegateSelf('commands').then((p) => (process.env.AIRLOCK_CGROUP = p))
  return root
}

export interface CommandCgroup { path: string; wrap(argv: string[]): string[]; kill(): void; remove(): Promise<void> }

export async function commandCgroup(id: string, lim: CommandLimits = COMMAND_LIMITS): Promise<CommandCgroup> {
  const path = join(await commandsRoot(), id)
  mkdirSync(path)
  writeFileSync(join(path, 'pids.max'), String(lim.pids))
  writeFileSync(join(path, 'memory.max'), String(lim.memoryBytes))
  if (existsSync(join(path, 'memory.swap.max'))) writeFileSync(join(path, 'memory.swap.max'), '0')
  writeFileSync(join(path, 'cpu.max'), `${lim.cpuPercent * 1000} 100000`)
  const kill = () => { try { writeFileSync(join(path, 'cgroup.kill'), '1') } catch { /* already gone */ } }
  return {
    path,
    // the first process moves itself in, then becomes the command: nothing runs outside the cgroup
    wrap: (argv) => ['sh', '-c', 'echo $$ > "$0/cgroup.procs" && exec "$@"', path, ...argv],
    kill,
    async remove() {
      kill()
      for (let i = 0; i < 50; i++) {
        try { rmdirSync(path); return } catch { await wait(20) }
      }
    },
  }
}

/** Read a counter from a command's cgroup; null when it cannot be read (unknown, not zero). */
export function readCounter(path: string, file: string): string | null {
  try { return readFileSync(join(path, file), 'utf8').trim() } catch { return null }
}
