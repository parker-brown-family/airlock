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
 */
export interface Split { commands: string[]; unparsed: boolean }

export function splitShell(line: string, depth = 0): Split {
  const commands: string[] = []
  let unparsed = false
  if (depth > 8) return { commands: [line], unparsed: true }
  let cur = ''
  let i = 0
  const n = line.length
  const pendingHeredocs: { delim: string; quoted: boolean; strip: boolean }[] = []
  const push = () => { const t = cur.trim(); if (t) commands.push(t); cur = '' }
  const inner = (text: string) => { const s = splitShell(text, depth + 1); commands.push(...s.commands); unparsed ||= s.unparsed }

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
      inner(line.slice(i + 1, e)); cur += ' SUBST '; i = e + 1; continue
    }
    if ((c === '$' || c === '<' || c === '>') && line[i + 1] === '(') {
      const e = closeParen(i + 1)
      if (e < 0) { unparsed = true; break }
      inner(line.slice(i + 2, e)); cur += ' SUBST '; i = e + 1; continue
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

  // judge each command without its leading assignments, and look inside sh -c strings
  const out: string[] = []
  for (const cmd of commands) {
    const bare = cmd.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*)\s+)+/, '')
    const m = /^(?:\/(?:usr\/)?bin\/)?(?:sh|bash|zsh|dash)\s+(?:-[a-z]*c[a-z]*)\s+('([^']*)'|"((?:[^"\\]|\\.)*)"|(\S+))/.exec(bare)
    if (m) {
      const s = splitShell(m[2] ?? (m[3] !== undefined ? m[3].replace(/\\(.)/g, '$1') : m[4]), depth + 1)
      out.push(...s.commands)
      unparsed ||= s.unparsed
    } else if (bare) out.push(bare)
  }
  return { commands: out, unparsed }
}
