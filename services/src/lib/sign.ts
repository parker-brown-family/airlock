/**
 * Signed documents: Ed25519 over the base64 of the JSON document, { b64, sig }.
 * Scuttled from Head Waters' assistant pass (parker-brown-family/head-waters, assistant/src/pass.ts),
 * which signs its envelope and scope the same way. open returns null rather than throwing.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto'
import { readFileSync } from 'node:fs'

export interface Signed { b64: string; sig: string }

export const MAX_B64 = 8192

export const privateKeyFrom = (b64: string): KeyObject => createPrivateKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'pkcs8' })
export const publicKeyFrom = (b64: string): KeyObject => createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' })
export const loadPrivate = (path: string): KeyObject => privateKeyFrom(readFileSync(path, 'utf8').trim())
export const loadPublic = (path: string): KeyObject => publicKeyFrom(readFileSync(path, 'utf8').trim())

/** A fresh key pair, both halves as base64 DER (pkcs8 private, spki public). */
export function newKeyPair(): { priv: string; pub: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return {
    priv: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    pub: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  }
}

export function signDoc(doc: object, key: KeyObject): Signed {
  const b64 = Buffer.from(JSON.stringify(doc)).toString('base64')
  if (b64.length > MAX_B64) throw new Error(`signed document too large: ${b64.length} > ${MAX_B64}`)
  return { b64, sig: sign(null, Buffer.from(b64), key).toString('base64') }
}

/** The document, when its signature verifies with this key; null otherwise (never throws). */
export function openDoc<T>(s: Partial<Signed> | null | undefined, key: KeyObject): T | null {
  if (!s || typeof s.b64 !== 'string' || typeof s.sig !== 'string' || s.b64.length > MAX_B64) return null
  try {
    if (!verify(null, Buffer.from(s.b64), key, Buffer.from(s.sig, 'base64'))) return null
    const doc = JSON.parse(Buffer.from(s.b64, 'base64').toString('utf8'))
    return doc && typeof doc === 'object' ? (doc as T) : null
  } catch {
    return null
  }
}

/** A grant, signed by trust (protocol.md, "Signed documents"). */
export interface Grant {
  v: 1
  grant: string
  agent: string
  owner: string
  session: string
  cmd_sha256: string
  target: string
  iat: number
  exp: number
  uses: 1
  nonce: string
}

/** An approval, signed by authz. */
export interface Approval {
  v: 1
  decision: 'allow' | 'approved'
  grant: string
  cmd_sha256: string
  profile: string
  policy_version: string
  by: 'policy' | `person:${string}`
  iat: number
}
