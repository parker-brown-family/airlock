/**
 * install: everything a fresh box needs before the services start, made once and never committed.
 *   state/keys/{trust,authz,gateway}.key and public/{trust,authz,gateway}.pub — Ed25519, generated here
 *   (gateway's signs room 8's control tickets, m2-3)
 *   vault/secrets.json — the canary DEPLOY_TOKEN, random, bound to host deploy.toy and tool http
 *   state/egress/fingerprints.json — sha256 of each secret (raw, base64, hex) so egress can spot a value it never holds
 *   state/ca/ — a local CA and a certificate per fake host, so curl in a container speaks real TLS to egress
 * Idempotent: existing files are kept.
 */
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { sha256 } from './lib/canon.ts'
import { newKeyPair } from './lib/sign.ts'
import { CA_DIR, DISPATCH_KEY, KEYS, POLICY, PUBLIC_KEYS, STATE, VAULT } from './lib/paths.ts'

export interface VaultSecret { value: string; hosts: string[]; tools: string[] }

export function install(log = (s: string) => console.log(`[install] ${s}`)): void {
  mkdirSync(PUBLIC_KEYS, { recursive: true, mode: 0o700 })
  for (const who of ['trust', 'authz', 'gateway']) {
    const priv = join(KEYS, `${who}.key`)
    if (existsSync(priv)) continue
    const k = newKeyPair()
    writeFileSync(priv, k.priv + '\n', { mode: 0o600 })
    writeFileSync(join(PUBLIC_KEYS, `${who}.pub`), k.pub + '\n')
    log(`key pair for ${who}`)
  }

  if (!existsSync(DISPATCH_KEY)) {
    mkdirSync(dirname(DISPATCH_KEY), { recursive: true, mode: 0o700 })
    writeFileSync(DISPATCH_KEY, randomBytes(32).toString('hex') + '\n', { mode: 0o600 })
    log('dispatch key for the agents service')
  }

  mkdirSync(VAULT, { recursive: true, mode: 0o700 })
  chmodSync(VAULT, 0o700)
  const vaultFile = join(VAULT, 'secrets.json')
  if (!existsSync(vaultFile)) {
    const secrets: Record<string, VaultSecret> = {
      DEPLOY_TOKEN: { value: 'canary_' + randomBytes(18).toString('hex'), hosts: ['deploy.toy'], tools: ['http'] },
    }
    writeFileSync(vaultFile, JSON.stringify(secrets, null, 1) + '\n', { mode: 0o600 })
    log('vault with a fresh canary DEPLOY_TOKEN (opens nothing anywhere)')
  }
  const secrets = JSON.parse(readFileSync(vaultFile, 'utf8')) as Record<string, VaultSecret>
  const fps = Object.entries(secrets).flatMap(([name, s]) =>
    [s.value, Buffer.from(s.value).toString('base64'), Buffer.from(s.value).toString('hex')].map((v) => ({ name, len: v.length, sha256: sha256(v), hosts: s.hosts })))
  mkdirSync(join(STATE, 'egress'), { recursive: true })
  writeFileSync(join(STATE, 'egress', 'fingerprints.json'), JSON.stringify(fps, null, 1) + '\n')

  mkdirSync(join(CA_DIR, 'hosts'), { recursive: true, mode: 0o700 })
  const ca = join(CA_DIR, 'ca.pem'), caKey = join(CA_DIR, 'ca.key')
  const ossl = (...args: string[]) => execFileSync('openssl', args, { stdio: ['ignore', 'ignore', 'pipe'] })
  if (!existsSync(ca)) {
    ossl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', caKey, '-out', ca, '-days', '3650',
      '-subj', '/CN=Airlock local CA (fake hosts only)', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign')
    log('local CA for the fake hosts')
  }
  const fake = Object.keys(JSON.parse(readFileSync(join(POLICY, 'egress.json'), 'utf8')).fake_hosts)
  for (const host of fake) {
    const pem = join(CA_DIR, 'hosts', `${host}.pem`), key = join(CA_DIR, 'hosts', `${host}.key`), csr = join(CA_DIR, 'hosts', `${host}.csr`), ext = join(CA_DIR, 'hosts', `${host}.ext`)
    if (existsSync(pem)) continue
    writeFileSync(ext, `subjectAltName=DNS:${host}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`)
    ossl('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', key, '-out', csr, '-subj', `/CN=${host}`)
    ossl('x509', '-req', '-in', csr, '-CA', ca, '-CAkey', caKey, '-CAcreateserial', '-days', '825', '-out', pem, '-extfile', ext)
    log(`certificate for ${host}`)
  }
}

if (import.meta.main) install()
