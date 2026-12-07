/**
 * Where things live (docs/contracts/layout.md). Every path can be moved by environment, so a test
 * can run a whole stack in a scratch directory and a container can mount exactly what it needs.
 */
import { join, resolve } from 'node:path'

/** The repository: code, policy, rooms, targets. Read-only inside every container. */
export const ROOT = resolve(import.meta.dirname, '..', '..', '..')
/** Unix sockets. On the far box, $XDG_RUNTIME_DIR/airlock. */
export const RUN = resolve(process.env.AIRLOCK_RUN ?? join(ROOT, 'run'))
/** Mutable data: ledger/, state/, vault/. Defaults to the repository (all three are gitignored). */
export const DATA = resolve(process.env.AIRLOCK_DATA ?? ROOT)
export const POLICY = resolve(process.env.AIRLOCK_POLICY ?? join(ROOT, 'policy'))

export const LEDGER_DIR = join(DATA, 'ledger')
export const STATE = join(DATA, 'state')
export const VAULT = join(DATA, 'vault')
export const KEYS = join(STATE, 'keys')
export const PUBLIC_KEYS = join(KEYS, 'public')
export const CA_DIR = join(STATE, 'ca')
export const TARGETS = join(ROOT, 'targets')
/** The key the agents service shows the gateway to be handed jobs; made at install, never given to a job. */
export const DISPATCH_KEY = join(STATE, 'gateway', 'dispatch.key')

/** Each socket in a directory of its own, so a container can be given exactly the doors it may use. */
export const sockDir = (name: string): string => join(RUN, name)
export const sockOf = (name: string): string => join(RUN, name, `${name}.sock`)
/** web reads the visitor API at the top of the runtime directory: a link to visitor/visitor.sock. */
export const VISITOR_LINK = join(RUN, 'visitor.sock')
/** Egress listens on one socket per caller, so it knows who asks. */
export const EGRESS_DIR = join(RUN, 'egress')
export const egressSock = (caller: string): string => join(EGRESS_DIR, `${caller}.sock`)
