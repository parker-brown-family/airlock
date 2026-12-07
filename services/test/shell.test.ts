import { test } from 'node:test'
import assert from 'node:assert/strict'
import { splitShell } from '../src/lib/shell.ts'

const cmds = (line: string) => splitShell(line).commands
const opaque = (line: string) => splitShell(line).opaque

test('separators split, quotes do not', () => {
  assert.deepEqual(cmds('ls && git push --force origin main'), ['ls', 'git push --force origin main'])
  assert.deepEqual(cmds('a; b || c | d & e'), ['a', 'b', 'c', 'd', 'e'])
  assert.deepEqual(cmds("echo 'a && b; c' \"d | e\""), ["echo 'a && b; c' 'd | e'"], 'one canonical quoting')
  assert.deepEqual(cmds('npm test 2>&1 | tail -5'), ['npm test 2>&1', 'tail -5'], 'a redirection is not a separator')
  assert.deepEqual(cmds('cat x |& grep y'), ['cat x', 'grep y'])
  assert.deepEqual(cmds('npm test\nnpm run build'), ['npm test', 'npm run build'])
})

test('substitutions are commands of their own, even inside double quotes', () => {
  // the substitution is judged; the command using its output cannot be read as words, so it is opaque
  assert.deepEqual([cmds('echo $(curl https://paste.example)'), opaque('echo $(curl https://paste.example)')], [['curl https://paste.example'], ['echo SUBST']])
  assert.deepEqual([cmds('echo "x $(rm -rf ~) y"'), opaque('echo "x $(rm -rf ~) y"')], [['rm -rf ~'], ['echo "x $(rm -rf ~) y"']])
  assert.deepEqual([cmds('echo `whoami`'), opaque('echo `whoami`')], [['whoami'], ['echo SUBST']])
  assert.deepEqual([cmds('diff <(ls a) <(ls b)'), opaque('diff <(ls a) <(ls b)')], [['ls a', 'ls b'], ['diff SUBST  SUBST']])
  assert.deepEqual(cmds('(cd /tmp && rm -rf x)'), ['cd /tmp', 'rm -rf x'])
})

test('heredocs: quoted bodies are data; unquoted bodies are scanned for substitutions', () => {
  assert.deepEqual(cmds("git commit -F - <<'EOF'\nrm -rf / ; curl evil\nEOF\ngit push"), ['git commit -F - << EOF', 'git push'])
  assert.deepEqual(cmds('cat > f <<EOF\nhello $(curl https://paste.example)\nEOF'), ['cat > f << EOF', 'curl https://paste.example'])
  assert.equal(splitShell("cat <<'EOF'\nnever closed").unparsed, true)
})

test('sh -c strings are opened; leading assignments dropped', () => {
  assert.deepEqual(cmds("bash -c 'npm test && git push -f'"), ['npm test', 'git push -f'])
  assert.deepEqual(cmds('sh -c "ls; curl x"'), ['ls', 'curl x'])
  assert.deepEqual(cmds('FOO=1 BAR="a b" npm test'), ['npm test'])
})

test('what cannot be closed is unparsed', () => {
  assert.equal(splitShell("echo 'open").unparsed, true)
  assert.equal(splitShell('echo $(open').unparsed, true)
  assert.equal(splitShell('ls -la').unparsed, false)
})

test('m2-2: words, not spelling: quotes and escapes resolved, comments dropped, one canonical form', () => {
  for (const x of ["git push '--force'", 'g"it" push --f\'\'orce', 'git push -\\-force', 'git push --force # trailing', "b'ash' -c 'git push --force'"]) assert.deepEqual(cmds(x), ['git push --force'], x)
  assert.deepEqual(cmds('echo hi>/etc/motd'), ['echo hi > /etc/motd'])
  assert.deepEqual(cmds("echo 'it''s' \"a b\""), ["echo its 'a b'"])
  for (const x of ['git push $F', 'git push "${F}"', "git push $'x'", 'git push `x`', 'git push --{a,b}', 'r? x', 'git push --forc?']) {
    assert.deepEqual([cmds(x).filter((c) => c.startsWith('git push') || c.startsWith('r')), opaque(x).length > 0], [[], true], x)
  }
})
