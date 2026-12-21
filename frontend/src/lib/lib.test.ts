import { addDays, isPartialBucket, validateInclusive } from './dates'
import { formatBRL, formatBRLWhole, formatCategory, formatDuration, formatPct, formatInt } from './format'
import { prefersReducedMotion } from './motion'
import { readFileSync } from 'node:fs'
import { rankCategories } from '../mock/data'

const cov = { start_date: '2017-01-02', end_date: '2018-09-04' }

test('formats BRL, zero and unavailable', () => {
  expect(formatBRL('1397021.10')).toBe('R$1,397,021.10')
  expect(formatBRL('0.00')).toBe('R$0.00')
  expect(formatBRL(null)).toBe('Unavailable')
  expect(formatPct('0.00')).toBe('0.00%')
  expect(formatPct(null)).toBe('Unavailable')
  expect(formatInt(0)).toBe('0')
})

test('date arithmetic ignores timezones and validates inclusive ranges', () => {
  expect(addDays('2018-02-28', 1)).toBe('2018-03-01')
  expect(validateInclusive('2018-01-01', '2018-01-31', cov)).toBeNull()
  expect(validateInclusive('2018-02-01', '2018-01-31', cov)).toMatch(/on or before/)
  expect(validateInclusive('2016-12-01', '2017-01-31', cov)).toMatch(/between/)
  expect(validateInclusive('2017-01-02', '2018-09-03', cov)).toMatch(/at most 366/)
  expect(validateInclusive('2018-09-01', '2018-09-03', cov)).toBeNull() // last day of coverage is end_date - 1
  expect(validateInclusive('2018-09-01', '2018-09-04', cov)).toMatch(/between/)
})

test('detects partial buckets', () => {
  expect(isPartialBucket({ start_date: '2018-01-03', end_date: '2018-01-08' }, 'week')).toBe(true)
  expect(isPartialBucket({ start_date: '2018-01-01', end_date: '2018-01-08' }, 'week')).toBe(false)
  expect(isPartialBucket({ start_date: '2018-01-15', end_date: '2018-02-01' }, 'month')).toBe(true)
  expect(isPartialBucket({ start_date: '2018-01-01', end_date: '2018-02-01' }, 'month')).toBe(false)
})

test('ranks categories by GMV then code, with ties', () => {
  const r = rankCategories([
    { category_code: 'b', category_label: 'B', items_sold: 1, gmv_brl: '50.00' },
    { category_code: 'a', category_label: 'A', items_sold: 1, gmv_brl: '50.00' },
    { category_code: 'c', category_label: 'C', items_sold: 1, gmv_brl: '70.00' },
  ])
  expect(r.map((c) => c.category_code)).toEqual(['c', 'a', 'b'])
})

test('readable category labels', () => {
  expect(formatCategory('computers_accessories')).toBe('Computers accessories')
  expect(formatCategory('Home furnishings')).toBe('Home furnishings')
  expect(formatCategory('Unknown')).toBe('Unknown')
})

test('prominent GMV drops cents without changing the exact formatter', () => {
  expect(formatBRLWhole('1236133.33')).toBe('R$1,236,133')
  expect(formatBRLWhole('0.49')).toBe('R$0')
  expect(formatBRLWhole(null)).toBe('Unavailable')
  expect(formatBRL('1236133.33')).toBe('R$1,236,133.33')
})

test('delivery duration reads as days and hours and keeps unavailable semantics', () => {
  expect(formatDuration('190.11')).toBe('7 d 22 h')
  expect(formatDuration('48.00')).toBe('2 d')
  expect(formatDuration('47.60')).toBe('2 d') // 1 d 24 h carries into days
  expect(formatDuration('23.96')).toBe('1 d') // would otherwise print as 24.0 h
  expect(formatDuration('5.25')).toBe('5.3 h')
  expect(formatDuration('0.00')).toBe('0.0 h')
  expect(formatDuration(null)).toBe('Unavailable')
  expect(formatDuration('-1.00')).toBe('-1.00 h') // never invents a duration from a bad value
})

test('chart animation follows the reduced-motion preference at call time', () => {
  const original = window.matchMedia
  try {
    window.matchMedia = ((q: string) => ({ matches: q.includes('reduce'), media: q })) as typeof window.matchMedia
    expect(prefersReducedMotion()).toBe(true)
    window.matchMedia = ((q: string) => ({ matches: false, media: q })) as typeof window.matchMedia
    expect(prefersReducedMotion()).toBe(false)
  } finally { window.matchMedia = original }
})

test('Tailwind dark variants follow the app theme attribute, not the OS preference', () => {
  const css = readFileSync('src/index.css', 'utf8')
  expect(css).toMatch(/@custom-variant dark \(&:where\(\[data-theme='dark'\]/)
  expect(css).not.toMatch(/@media \(prefers-color-scheme: dark\)/)
})
