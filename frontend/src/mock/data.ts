// Deterministic SYNTHETIC data. Nothing here comes from Olist or any real business.
import { addDays, diffDays, weekday } from '../lib/dates'
import type { Bucket, Category, Grain, Kpis } from '../api/types'

export const COVERAGE = { start_date: '2017-01-02', end_date: '2018-09-04' }
export const DATASET_VERSION = 'synthetic-demo-1'
// A deliberate zero-volume window (inclusive start, exclusive end) to exercise empty states.
export const GAP = { start_date: '2017-02-06', end_date: '2017-02-16' }

const CATEGORIES: [code: string, label: string, weight: number][] = [
  ['home_furnishings', 'Home furnishings', 15], ['health_beauty', 'Health & beauty', 14], ['sports_leisure', 'Sports & leisure', 12],
  ['computer_accessories', 'Computer accessories', 11], ['watches_gifts', 'Watches & gifts', 10], ['toys', 'Toys', 8],
  ['garden_tools', 'Garden tools', 7], ['auto_parts', 'Auto parts', 6], ['consumer_electronics', 'Consumer electronics', 6],
  ['baby', 'Baby', 5], ['perfumery', 'Perfumery', 5], ['stationery', 'Stationery', 4], ['pet_supplies', 'Pet supplies', 4],
  ['luggage', 'Luggage', 3], ['musical_instruments', 'Musical instruments', 3], ['books', 'Books', 2], ['fashion_accessories', 'Fashion accessories', 2],
  ['arts_crafts', 'Arts & crafts', 1], ['__unknown__', 'Unknown category', 1],
]

interface Day { o: number; d: number; m: number; gmv: number; fr: number; c: number; dt: number; dtSum: number; ot: number; otOn: number; rv: number; rvSum: number; cats: [gmv: number, items: number][] }

function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

let days: Day[] | undefined
function allDays(): Day[] {
  if (days) return days
  const n = diffDays(COVERAGE.start_date, COVERAGE.end_date)
  days = []
  for (let i = 0; i < n; i++) {
    const date = addDays(COVERAGE.start_date, i)
    const r = rng(i + 1)
    if (date >= GAP.start_date && date < GAP.end_date) {
      days.push({ o: 0, d: 0, m: 0, gmv: 0, fr: 0, c: 0, dt: 0, dtSum: 0, ot: 0, otOn: 0, rv: 0, rvSum: 0, cats: CATEGORIES.map(() => [0, 0]) })
      continue
    }
    const wd = weekday(date)
    const trend = 28 + i * 0.22
    const season = date.slice(5, 7) === '11' ? 1.45 : date.slice(5, 7) === '12' ? 0.9 : 1
    const o = Math.round(trend * season * (wd === 0 || wd === 6 ? 0.75 : 1.05) * (0.85 + r() * 0.3))
    const c = Math.round(o * (0.012 + r() * 0.02))
    const d = Math.round((o - c) * (0.9 + r() * 0.06))
    const m = Math.max(0, d - Math.round(r() * 1.5))
    const avgItem = 9000 + Math.round(r() * 3500) // cents
    const gmv = Math.round(m * avgItem * (1 + r() * 0.2))
    const fr = Math.round(gmv * (0.13 + r() * 0.04))
    const dt = Math.max(0, d - Math.round(r() * 2))
    const dtSum = Math.round(dt * (240 + r() * 90) * 100) // hundredths of an hour
    const ot = dt
    const otOn = Math.round(ot * (0.88 + r() * 0.08))
    const rv = Math.round(d * (0.55 + r() * 0.15))
    const rvSum = Math.round(rv * (3.9 + r() * 0.7))
    // Split GMV across categories; remainder goes to the first so category sums reconcile.
    const wts = CATEGORIES.map((c2) => c2[2] * (0.6 + r() * 0.8))
    const wSum = wts.reduce((a, b) => a + b, 0)
    const cats: [number, number][] = wts.map((w) => [Math.floor((gmv * w) / wSum), Math.floor((m * 1.25 * w) / wSum)])
    cats[0][0] += gmv - cats.reduce((s, x) => s + x[0], 0)
    days.push({ o, d, m, gmv, fr, c, dt, dtSum, ot, otOn, rv, rvSum, cats })
  }
  return days
}

const dec = (cents: number) => `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`
/** num/den rounded half-up to two places; null when there is no denominator. */
const ratio = (num: number, den: number, mult: number) => (den === 0 ? null : dec(Math.floor((2 * num * mult + den) / (2 * den))))

function kpis(a: Omit<Day, 'cats'>): Kpis {
  return {
    orders_placed: a.o, delivered_orders: a.d, merchandise_orders: a.m,
    gmv_brl: dec(a.gmv), freight_brl: dec(a.fr), aov_brl: a.m ? dec(Math.floor((2 * a.gmv + a.m) / (2 * a.m))) : null,
    canceled_orders: a.c, cancellation_rate_pct: ratio(a.c, a.o, 10000),
    delivery_time_orders: a.dt, avg_delivery_hours: a.dt ? dec(Math.floor((2 * a.dtSum + a.dt) / (2 * a.dt))) : null,
    on_time_eligible_orders: a.ot, on_time_orders: a.otOn, on_time_rate_pct: ratio(a.otOn, a.ot, 10000),
    reviewed_orders: a.rv, avg_review_score: ratio(a.rvSum, a.rv, 100),
  }
}

function sum(start: string, end: string): Day {
  const all = allDays()
  const acc: Day = { o: 0, d: 0, m: 0, gmv: 0, fr: 0, c: 0, dt: 0, dtSum: 0, ot: 0, otOn: 0, rv: 0, rvSum: 0, cats: CATEGORIES.map(() => [0, 0]) }
  const from = diffDays(COVERAGE.start_date, start)
  const to = diffDays(COVERAGE.start_date, end)
  for (let i = from; i < to; i++) {
    const x = all[i]
    for (const k of ['o', 'd', 'm', 'gmv', 'fr', 'c', 'dt', 'dtSum', 'ot', 'otOn', 'rv', 'rvSum'] as const) acc[k] += x[k]
    x.cats.forEach((c, j) => { acc.cats[j][0] += c[0]; acc.cats[j][1] += c[1] })
  }
  return acc
}

export const summaryMetrics = (start: string, end: string) => kpis(sum(start, end))

const nextBoundary = (d: string, grain: Grain) => {
  if (grain === 'day') return addDays(d, 1)
  if (grain === 'week') return addDays(d, ((8 - weekday(d)) % 7) || 7)
  const [y, m] = d.split('-').map(Number)
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`
}

export function buckets(start: string, end: string, grain: Grain): Bucket[] {
  const out: Bucket[] = []
  for (let s = start; s < end;) {
    const e = nextBoundary(s, grain) < end ? nextBoundary(s, grain) : end
    out.push({ start_date: s, end_date: e, metrics: summaryMetrics(s, e) })
    s = e
  }
  return out
}

/** Sort by GMV descending, then category code ascending (byte order). */
export function rankCategories(rows: Category[]): Category[] {
  return [...rows].sort((a, b) => Number(BigInt(b.gmv_brl.replace('.', '')) - BigInt(a.gmv_brl.replace('.', ''))) || (a.category_code < b.category_code ? -1 : a.category_code > b.category_code ? 1 : 0))
}

export function categories(start: string, end: string): Category[] {
  const acc = sum(start, end)
  return rankCategories(
    CATEGORIES.map((c, j) => ({ category_code: c[0], category_label: c[1], items_sold: acc.cats[j][1], gmv_brl: dec(acc.cats[j][0]) })).filter((c) => c.items_sold > 0 || c.gmv_brl !== '0.00'),
  )
}
