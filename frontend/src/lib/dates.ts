// Calendar dates are plain YYYY-MM-DD strings; UTC arithmetic keeps browser timezones out of it.
const MS = 86_400_000
const parse = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10))
const fmt = (ms: number) => new Date(ms).toISOString().slice(0, 10)

export const addDays = (d: string, n: number) => fmt(parse(d) + n * MS)
export const diffDays = (a: string, b: string) => Math.round((parse(b) - parse(a)) / MS)
export const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && fmt(parse(s)) === s
export const weekday = (d: string) => new Date(parse(d)).getUTCDay() // 0 = Sunday

export const MAX_DAYS = 366

/** Inclusive date picker values -> API half-open range, or an error message. */
export function validateInclusive(start: string, endInclusive: string, coverage: { start_date: string; end_date: string }): string | null {
  if (!isDate(start) || !isDate(endInclusive)) return 'Enter both dates.'
  const end = addDays(endInclusive, 1)
  if (start >= end) return 'The start date must be on or before the end date.'
  if (start < coverage.start_date || end > coverage.end_date) return `Choose dates between ${coverage.start_date} and ${addDays(coverage.end_date, -1)}.`
  if (diffDays(start, end) > MAX_DAYS) return `Choose a range of at most ${MAX_DAYS} days.`
  return null
}

/** A bucket is partial when clipped by the request: not Monday/day-one start, or an end that is not the next natural boundary. */
export function isPartialBucket(b: { start_date: string; end_date: string }, grain: 'day' | 'week' | 'month'): boolean {
  if (grain === 'day') return false
  if (grain === 'week') return weekday(b.start_date) !== 1 || diffDays(b.start_date, b.end_date) < 7
  const startsOnFirst = b.start_date.endsWith('-01')
  return !startsOnFirst || !b.end_date.endsWith('-01')
}

const label = (d: string, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-US', { ...o, timeZone: 'UTC' }).format(parse(d))
export const shortDate = (d: string) => label(d, { month: 'short', day: 'numeric' })
export const longDate = (d: string) => label(d, { month: 'short', day: 'numeric', year: 'numeric' })
export const monthYear = (d: string) => label(d, { month: 'short', year: '2-digit' })

const STAMP = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-](\d{2}):(\d{2}))$/

/**
 * The instant of an RFC 3339 timestamp with an explicit offset (`Z` or `+hh:mm`/`-hh:mm`), in whole
 * microseconds since the epoch, which is the precision PostgreSQL keeps; `Date.parse` would round to
 * milliseconds and accept local-time or free-form text. Returns `undefined` when the value is not such
 * a timestamp or names a date/time that does not exist.
 */
export function instantMicros(v: unknown): bigint | undefined {
  const m = typeof v === 'string' ? STAMP.exec(v) : null
  if (!m || !isDate(m[1]) || +m[2] > 23 || +m[3] > 59 || +m[4] > 59 || (m[7] !== undefined && (+m[7] > 23 || +m[8] > 59))) return undefined
  const [y, mo, d] = m[1].split('-').map(Number)
  const offsetMin = m[7] === undefined ? 0 : (m[6][0] === '-' ? -1 : 1) * (+m[7] * 60 + +m[8])
  const ms = Date.UTC(y, mo - 1, d, +m[2], +m[3], +m[4]) - offsetMin * 60_000
  return BigInt(ms) * 1000n + BigInt((m[5] ?? '').padEnd(6, '0'))
}

/** True when both inputs are valid RFC 3339 timestamps representing the exact same microsecond instant. */
export function sameInstant(a: unknown, b: unknown): boolean {
  const ma = instantMicros(a)
  const mb = instantMicros(b)
  return ma !== undefined && mb !== undefined && ma === mb
}
