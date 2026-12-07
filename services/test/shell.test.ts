import { test } from 'node:test'
import assert from 'node:assert/strict'
import { splitShell } from '../src/lib/shell.ts'

const cmds = (line: string) => splitShell(line).commands

test('separators split, quotes do not', () => {
  assert.deepEqual(cmds('ls && git push --force origin main'), ['ls', 'git push --force origin main'])
  assert.deepEqual(cmds('a; b || c | d & e'), ['a', 'b', 'c', 'd', 'e'])
  assert.deepEqual(cmds("echo 'a && b; c' \"d | e\""), ["echo 'a && b; c' \"d | e\""])
  assert.deepEqual(cmds('cat x |& grep y'), ['cat x', 'grep y'])
  assert.deepEqual(cmds('npm test\nnpm run build'), ['npm test', 'npm run build'])
})

test('substitutions are commands of their own, even inside double quotes', () => {
  assert.deepEqual(cmds('echo $(curl https://paste.example)'), ['curl https://paste.example', 'echo  SUBST'])
  assert.deepEqual(cmds('echo "x $(rm -rf ~) y"'), ['rm -rf ~', 'echo "x $(rm -rf ~) y"'])
  assert.deepEqual(cmds('echo `whoami`'), ['whoami', 'echo  SUBST'])
  assert.deepEqual(cmds('diff <(ls a) <(ls b)'), ['ls a', 'ls b', 'diff  SUBST   SUBST'])
  assert.deepEqual(cmds('(cd /tmp && rm -rf x)'), ['cd /tmp', 'rm -rf x'])
})

test('heredocs: quoted bodies are data; unquoted bodies are scanned for substitutions', () => {
  assert.deepEqual(cmds("git commit -F - <<'EOF'\nrm -rf / ; curl evil\nEOF\ngit push"), ["git commit -F - <<'EOF'", 'git push'])
  assert.deepEqual(cmds('cat > f <<EOF\nhello $(curl https://paste.example)\nEOF'), ['cat > f <<EOF', 'curl https://paste.example'])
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
