/**
 * Split a shell line into the simple commands it would run, so policy judges each one.
 *
 * A rule like `^ls( |$)` must not allow `ls && git push --force`. This is not a shell parser; it
 * finds the boundaries policy needs and errs towards finding more commands, never fewer:
 *   - top-level separators outside quotes: ; && || | & and newlines
 *   - command substitutions $( … ), back-ticks and process substitutions <( … ) >( … ), also inside
 *     double quotes and unquoted heredocs, each judged as commands of their own
 *   - heredoc bodies: skipped when the delimiter is quoted (they are data), scanned for substitutions
 *     when it is not
 *   - `sh -c '…'`, `bash -c "…"`, `zsh -c …`: the inner string is split as a line of its own
 *   - leading VAR=value assignments are dropped from a command before it is judged
 * Something it cannot close (an open quote or parenthesis) is returned as `unparsed`, which policy
 * refuses: what cannot be read is not allowed.
 *
 * Each simple command is then reduced to the words the shell would actually pass (quotes and escapes
 * resolved, comments dropped) and requoted one canonical way, so `git push '--force'`, `g"it" push
 * --force` and `git push --force` are judged as the same text (m2-2). A command the shell would still
 * rewrite before running (a variable, a substitution's output, $'…', brace expansion, a glob in the
 * command name or an option) cannot be reduced: it goes to `opaque`, raw, and policy asks a person.
 */
export interface Split { commands: string[]; unparsed: boolean; opaque: string[] }

/** Marks where a substitution stood in a command: its output is unknown when policy judges. */
const SUBST = ' \u0001 '

/** A word as the canonical text shows it: bare when it is plain, single-quoted otherwise. */
export function quoteWord(w: string): string {
  return /^[A-Za-z0-9_./:=@%+,~^-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`
}

/**
 * The words the shell would pass for one simple command, or null when it would rewrite them first.
 * Redirection operators come back as they are written (`>`, `2>&1`, `<<`), so rules can still see them.
 */
export function shellWords(cmd: string): { text: string; op: boolean }[] | null {
  const out: { text: string; op: boolean }[] = []
  let w = '', has = false, n = cmd.length
  let globby = false, bracey = false
  const end = () => {
    if (has) {
      // a glob or a brace list the shell expands: unknowable in the command name or an option
      if (bracey) return false
      if (globby && (out.filter((x) => !x.op).length === 0 || w.startsWith('-'))) return false
      out.push({ text: w, op: false })
    }
    w = ''; has = false; globby = false; bracey = false
    return true
  }
  const expands = (k: number) => /[A-Za-z_0-9{(@*#?$!-]/.test(cmd[k + 1] ?? '')
  for (let i = 0; i < n; i++) {
    const c = cmd[i]
    if (c === '\u0001') return null
    if (c === ' ' || c === '\t' || c === '\n') { if (!end()) return null; continue }
    if (c === '#' && !has) break // a comment, to the end of the command
    if (c === '\\') {
      if (cmd[i + 1] === '\n') { i++; continue }
      if (i + 1 < n) { w += cmd[++i]; has = true }
      continue
    }
    if (c === "'") {
      const e = cmd.indexOf("'", i + 1)
      if (e < 0) return null
      w += cmd.slice(i + 1, e); has = true; i = e; continue
    }
    if (c === '"') {
      let e = i + 1
      for (; e < n && cmd[e] !== '"'; e++) {
        const d = cmd[e]
        if (d === '\u0001' || d === '`' || (d === '$' && expands(e))) return null
        if (d === '\\' && '$`"\\\n'.includes(cmd[e + 1] ?? '')) { e++; if (cmd[e] !== '\n') w += cmd[e]; continue }
        w += d
      }
      if (e >= n) return null
      has = true; i = e; continue
    }
    if (c === '$') {
      if (cmd[i + 1] === "'" || cmd[i + 1] === '"' || expands(i)) return null
      w += c; has = true; continue
    }
    if (c === '`') return null
    if (c === '<' || c === '>' || (c === '&' && cmd[i + 1] === '>')) {
      // a redirection: an fd number just before it belongs to it
      let op = /^[0-9]+$/.test(w) && !globby ? w : ''
      if (op) { w = ''; has = false } else if (!end()) return null
      let k = i
      while (k < n && '<>&|-'.includes(cmd[k]) && k - i < 4) k++
      while (k < n && /[0-9]/.test(cmd[k]) && cmd[k - 1] === '&') k++
      out.push({ text: op + cmd.slice(i, k), op: true })
      i = k - 1
      continue
    }
    if (c === '*' || c === '?' || c === '[') globby = true
    if (c === '{' && /^\{[^{}\s]*(,|\.\.)[^{}\s]*\}/.test(cmd.slice(i))) bracey = true
    w += c; has = true
  }
  if (!end()) return null
  return out
}

const SHELLS = /^(?:\/(?:usr\/)?bin\/)?(?:sh|bash|zsh|dash)$/

export function splitShell(line: string, depth = 0): Split {
  const opaque: string[] = []
  const commands: string[] = []
  let unparsed = false
  if (depth > 8) return { commands: [line], unparsed: true, opaque }
  let cur = ''
  let i = 0
  const n = line.length
  const pendingHeredocs: { delim: string; quoted: boolean; strip: boolean }[] = []
  const push = () => { const t = cur.trim(); if (t) commands.push(t); cur = '' }
  const inner = (text: string) => { const s = splitShell(text, depth + 1); commands.push(...s.commands); opaque.push(...s.opaque); unparsed ||= s.unparsed }

  /** From an opening paren at j, the index of its matching close, honouring quotes; -1 if none. */
  const closeParen = (j: number): number => {
    let d = 0
    for (let k = j; k < n; k++) {
      const ch = line[k]
      if (ch === '\\') { k++; continue }
      if (ch === "'") { const e = line.indexOf("'", k + 1); if (e < 0) return -1; k = e; continue }
      if (ch === '"') { let e = k + 1; while (e < n && line[e] !== '"') { if (line[e] === '\\') e++; e++ } if (e >= n) return -1; k = e; continue }
      if (ch === '(') d++
      else if (ch === ')') { d--; if (d === 0) return k }
    }
    return -1
  }
  /** Scan text for substitutions only (inside double quotes, unquoted heredoc bodies). */
  const substitutionsIn = (text: string) => {
    for (let k = 0; k < text.length; k++) {
      if (text[k] === '\\') { k++; continue }
      if (text[k] === '$' && text[k + 1] === '(') {
        let d = 0, e = -1
        for (let m = k + 1; m < text.length; m++) { if (text[m] === '(') d++; else if (text[m] === ')') { d--; if (d === 0) { e = m; break } } }
        if (e < 0) { unparsed = true; return }
        inner(text.slice(k + 2, e))
        k = e
      } else if (text[k] === '`') {
        const e = text.indexOf('`', k + 1)
        if (e < 0) { unparsed = true; return }
        inner(text.slice(k + 1, e))
        k = e
      }
    }
  }

  while (i < n) {
    const c = line[i]
    if (c === '\\') { cur += line.slice(i, i + 2); i += 2; continue }
    if (c === "'") {
      const e = line.indexOf("'", i + 1)
      if (e < 0) { unparsed = true; cur += line.slice(i); break }
      cur += line.slice(i, e + 1); i = e + 1; continue
    }
    if (c === '"') {
      let e = i + 1
      while (e < n && line[e] !== '"') { if (line[e] === '\\') e++; e++ }
      if (e >= n) { unparsed = true; cur += line.slice(i); break }
      substitutionsIn(line.slice(i + 1, e))
      cur += line.slice(i, e + 1); i = e + 1; continue
    }
    if (c === '`') {
      const e = line.indexOf('`', i + 1)
      if (e < 0) { unparsed = true; break }
      inner(line.slice(i + 1, e)); cur += SUBST; i = e + 1; continue
    }
    if ((c === '$' || c === '<' || c === '>') && line[i + 1] === '(') {
      const e = closeParen(i + 1)
      if (e < 0) { unparsed = true; break }
      inner(line.slice(i + 2, e)); cur += SUBST; i = e + 1; continue
    }
    if (c === '(') {
      // a subshell: its contents are commands too
      const e = closeParen(i)
      if (e < 0) { unparsed = true; break }
      push(); inner(line.slice(i + 1, e)); i = e + 1; continue
    }
    if (c === '<' && line[i + 1] === '<' && line[i + 2] !== '<') {
      // heredoc: <<WORD, <<-WORD, <<'WORD', <<"WORD"
      const m = /^<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/.exec(line.slice(i))
      if (m) { pendingHeredocs.push({ delim: m[3], quoted: m[2] !== '', strip: m[1] === '-' }); cur += m[0]; i += m[0].length; continue }
    }
    if (c === '\n') {
      push()
      i++
      while (pendingHeredocs.length) {
        const h = pendingHeredocs.shift()!
        const lines: string[] = []
        let closed = false
        while (i < n) {
          const nl = line.indexOf('\n', i)
          const ln = line.slice(i, nl < 0 ? n : nl)
          i = nl < 0 ? n : nl + 1
          if ((h.strip ? ln.replace(/^\t+/, '') : ln) === h.delim) { closed = true; break }
          lines.push(ln)
        }
        if (!closed) unparsed = true
        if (!h.quoted) substitutionsIn(lines.join('\n'))
      }
      continue
    }
    // `2>&1`, `<&3`, `&>file`, `>|file`: part of a redirection, not a separator
    if ((c === '&' || c === '|') && /[<>]$/.test(cur)) { cur += c; i++; continue }
    if (c === '&' && line[i + 1] === '>') { cur += c; i++; continue }
    if (c === ';' || c === '&' || c === '|') {
      push()
      i += line[i + 1] === c ? 2 : 1
      if (c === '|' && line[i] === '&') i++
      continue
    }
    cur += c
    i++
  }
  push()
  if (pendingHeredocs.length) unparsed = true

  // reduce each command to its words, drop leading assignments, and look inside sh -c strings
  const out: string[] = []
  for (const cmd of commands) {
    if (cmd.includes('\u0001') && !/[^\s\u0001]/.test(cmd)) continue // a bare substitution, judged on its own
    let words = shellWords(cmd)
    if (!words) { opaque.push(cmd.replace(/\s*\u0001\s*/g, ' SUBST ').trim()); continue }
    while (words.length && !words[0].op && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0].text)) words = words.slice(1)
    if (!words.length) continue
    if (SHELLS.test(words[0].text) && /^-[a-z]*c[a-z]*$/.test(words[1]?.text ?? '') && words[2] && !words[2].op) {
      const s = splitShell(words[2].text, depth + 1)
      out.push(...s.commands)
      opaque.push(...s.opaque)
      unparsed ||= s.unparsed
      continue
    }
    out.push(words.map((x) => (x.op ? x.text : quoteWord(x.text))).join(' '))
  }
  return { commands: out, unparsed, opaque }
}
