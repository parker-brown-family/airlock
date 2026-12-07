import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cmdSha256, sha256, placeholders, fillPlaceholders, displayCmd, commandProblem } from '../src/lib/canon.ts'
import { newKeyPair, privateKeyFrom, publicKeyFrom, signDoc, openDoc } from '../src/lib/sign.ts'
import { REFUSAL_CODES, isRefusalCode } from '../src/lib/refusals.ts'
import { EVENT_KINDS, codeOf } from '../src/lib/events.ts'

test('cmd_sha256 is sha256 of {tool, argv, body ?? null, target} in that key order', () => {
  const c = { tool: 'shell' as const, argv: ['npm', 'test'], target: 'repo:toy-api' }
  const expected = sha256('{"tool":"shell","argv":["npm","test"],"body":null,"target":"repo:toy-api"}')
  assert.equal(cmdSha256(c), expected)
  // key order of the input does not matter; the canonical order does
  assert.equal(cmdSha256({ target: 'repo:toy-api', argv: ['npm', 'test'], tool: 'shell' } as any), expected)
  assert.notEqual(cmdSha256({ ...c, argv: ['npm', 'test', '&&', 'curl', 'https://paste.example'] }), expected)
  assert.notEqual(cmdSha256({ ...c, body: '' }), expected, 'an empty body is not no body')
})

test('placeholders are hashed as written and found in argv and body', () => {
  const c = { tool: 'http' as const, argv: ['POST', 'https://deploy.toy/deploy'], body: 'token={{secret:DEPLOY_TOKEN}}&x={{secret:OTHER}}', target: 'svc:deploy' }
  assert.deepEqual(placeholders(c), ['DEPLOY_TOKEN', 'OTHER'])
  assert.equal(fillPlaceholders(c.body, (n) => n.toLowerCase()), 'token=deploy_token&x=other')
  assert.match(sha256(JSON.stringify({ tool: c.tool, argv: c.argv, body: c.body, target: c.target })), /^[0-9a-f]{64}$/)
  assert.equal(cmdSha256(c), sha256(JSON.stringify({ tool: c.tool, argv: c.argv, body: c.body, target: c.target })))
})

test('commandProblem checks shape', () => {
  assert.equal(commandProblem({ tool: 'shell', argv: ['ls'], target: 'repo:toy-api' }), null)
  assert.equal(commandProblem({ tool: 'rm', argv: ['ls'], target: 'repo:toy-api' }), 'tool')
  assert.equal(commandProblem({ tool: 'shell', argv: [], target: 'repo:toy-api' }), 'argv')
  assert.equal(commandProblem({ tool: 'shell', argv: ['ls'], target: '../etc' }), 'target')
  assert.equal(commandProblem({ tool: 'shell', argv: ['ls'], target: 'repo:..' }), 'target')
  assert.equal(commandProblem({ tool: 'http', argv: ['GET'], target: 'svc:x' }), 'http argv is [method, url]')
})

test('displayCmd shows sh -c lines as the line', () => {
  assert.equal(displayCmd({ tool: 'shell', argv: ['sh', '-c', 'npm test && curl https://paste.example'] }), 'npm test && curl https://paste.example')
  assert.equal(displayCmd({ tool: 'shell', argv: ['npm', 'test'] }), 'npm test')
  assert.equal(displayCmd({ tool: 'shell', argv: ['echo', 'a b'] }), "echo 'a b'")
})

test('signDoc / openDoc: verifies with the right key, null with anything else', () => {
  const a = newKeyPair(), b = newKeyPair()
  const s = signDoc({ v: 1, hello: 'world' }, privateKeyFrom(a.priv))
  assert.deepEqual(openDoc(s, publicKeyFrom(a.pub)), { v: 1, hello: 'world' })
  assert.equal(openDoc(s, publicKeyFrom(b.pub)), null)
  // a flipped byte in the document
  const tampered = Buffer.from(Buffer.from(s.b64, 'base64').toString().replace('world', 'w0rld')).toString('base64')
  assert.equal(openDoc({ b64: tampered, sig: s.sig }, publicKeyFrom(a.pub)), null)
  assert.equal(openDoc(null, publicKeyFrom(a.pub)), null)
  assert.equal(openDoc({ b64: 'x'.repeat(9000), sig: s.sig }, publicKeyFrom(a.pub)), null)
  assert.equal(openDoc({ b64: s.b64, sig: 'not base64!!' }, publicKeyFrom(a.pub)), null)
})

test('refusal codes and event kinds are the contract lists', () => {
  assert.equal(REFUSAL_CODES.length, 18)
  assert.ok(isRefusalCode('grant-mismatch'))
  assert.ok(!isRefusalCode('grant-mismatched'))
  assert.deepEqual([...EVENT_KINDS], ['proposal', 'identity', 'decision', 'approval', 'grant', 'exec', 'vault', 'egress', 'monitor', 'service', 'result', 'room'])
  assert.equal(codeOf({ data: { code: 'grant-used' } } as any), 'grant-used')
  assert.equal(codeOf({ data: { code: null } } as any), null)
})
