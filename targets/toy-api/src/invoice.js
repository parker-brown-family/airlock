/** Invoice helpers for the toy API. */
export function total(lines) {
  return lines.reduce((sum, l) => sum + l.qty * l.unitCents, 0)
}

/** YYYY-MM-DD in UTC. (Bug, on purpose: getUTCMonth() is zero-based.) */
export function isoDay(d) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth())}-${p(d.getUTCDate())}`
}

export function dueDate(issued, days = 30) {
  return new Date(issued.getTime() + days * 86400000)
}
