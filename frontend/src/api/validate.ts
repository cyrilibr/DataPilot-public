import { ApiError } from './errors'
import { isDate } from '../lib/dates'
import type { AnalyticsApi, Categories, Dataset, DateRange, Grain, Kpis, Summary, Timeseries } from './types'

// Runtime checks for the OpenAPI v1 shapes. Anything off becomes a readable BAD_RESPONSE.
const bad = (what: string, why: string): never => {
  throw new ApiError(200, 'BAD_RESPONSE', `The API returned unexpected data (${what}: ${why}). Try again, or contact support.`)
}
type Obj = Record<string, unknown>
const obj = (v: unknown, what: string): Obj => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : bad(what, 'expected an object'))
const str = (v: unknown, what: string) => (typeof v === 'string' && v.length > 0 ? v : bad(what, 'expected text'))
const date = (v: unknown, what: string) => (typeof v === 'string' && isDate(v) ? v : bad(what, 'expected a YYYY-MM-DD date'))
const count = (v: unknown, what: string) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : bad(what, 'expected a non-negative integer'))
const decimal = (v: unknown, what: string) => (typeof v === 'string' && /^(0|[1-9][0-9]*)[.][0-9]{2}$/.test(v) ? v : bad(what, 'expected a two-place decimal string'))
const nullDecimal = (v: unknown, what: string) => (v === null ? null : decimal(v, what))
const oneOf = <T extends string>(v: unknown, set: readonly T[], what: string): T => (set.includes(v as T) ? (v as T) : bad(what, `expected one of ${set.join(', ')}`))
const int = (v: unknown, lo: number, hi: number, what: string) => (typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi ? v : bad(what, `expected an integer from ${lo} to ${hi}`))

function range(o: Obj, what: string): DateRange {
  const r = { start_date: date(o.start_date, `${what}.start_date`), end_date: date(o.end_date, `${what}.end_date`) }
  return r.start_date < r.end_date ? r : bad(what, 'start_date must precede end_date')
}

export function parseDataset(v: unknown): Dataset {
  const o = obj(v, 'dataset')
  const coverage = range(obj(o.coverage, 'dataset.coverage'), 'dataset.coverage')
  const def = range(obj(o.default_range, 'dataset.default_range'), 'dataset.default_range')
  if (def.start_date < coverage.start_date || def.end_date > coverage.end_date) bad('dataset.default_range', 'lies outside coverage')
  return {
    dataset_version: str(o.dataset_version, 'dataset.dataset_version'), source: oneOf(o.source, ['olist', 'synthetic'], 'dataset.source'),
    published_at: typeof o.published_at === 'string' && !Number.isNaN(Date.parse(o.published_at)) ? o.published_at : bad('dataset.published_at', 'expected a timestamp'),
    currency: oneOf(o.currency, ['BRL'], 'dataset.currency'), coverage, default_range: def,
  }
}

const cents = (d: string) => BigInt(d.replace('.', ''))
/** Half-up n/d at two places scaled by `mult`; the server may differ by one unit of the last place. */
const near = (got: string, n: bigint, d: bigint, mult: bigint) => {
  const want = (2n * n * mult + d) / (2n * d)
  const diff = cents(got) - want
  return diff >= -1n && diff <= 1n
}

function kpis(v: unknown, what: string): Kpis {
  const o = obj(v, what)
  const c = (k: string) => count(o[k], `${what}.${k}`)
  const d = (k: string) => decimal(o[k], `${what}.${k}`)
  const n = (k: string) => nullDecimal(o[k], `${what}.${k}`)
  const k: Kpis = {
    orders_placed: c('orders_placed'), delivered_orders: c('delivered_orders'), merchandise_orders: c('merchandise_orders'), gmv_brl: d('gmv_brl'), freight_brl: d('freight_brl'),
    aov_brl: n('aov_brl'), canceled_orders: c('canceled_orders'), cancellation_rate_pct: n('cancellation_rate_pct'), delivery_time_orders: c('delivery_time_orders'),
    avg_delivery_hours: n('avg_delivery_hours'), on_time_eligible_orders: c('on_time_eligible_orders'), on_time_orders: c('on_time_orders'),
    on_time_rate_pct: n('on_time_rate_pct'), reviewed_orders: c('reviewed_orders'), avg_review_score: n('avg_review_score'),
  }
  // Semantic limits from docs/METRICS.md: eligible counts nest, rates are 0-100, scores 1-5, null exactly when the denominator is 0.
  const le = (a: keyof Kpis, b: keyof Kpis) => { if ((k[a] as number) > (k[b] as number)) bad(`${what}.${a}`, `cannot exceed ${b}`) }
  le('delivered_orders', 'orders_placed'); le('canceled_orders', 'orders_placed'); le('merchandise_orders', 'delivered_orders')
  le('delivery_time_orders', 'delivered_orders'); le('on_time_eligible_orders', 'delivery_time_orders'); le('on_time_orders', 'on_time_eligible_orders'); le('reviewed_orders', 'delivered_orders')
  const pair = (value: string | null, denominator: number, name: string, lo: bigint, hi: bigint) => {
    if ((value === null) !== (denominator === 0)) bad(`${what}.${name}`, value === null ? 'missing although its denominator is positive' : 'present although its denominator is zero')
    if (value !== null && (cents(value) < lo || cents(value) > hi)) bad(`${what}.${name}`, `out of range (${Number(lo) / 100} to ${Number(hi) / 100})`)
  }
  pair(k.aov_brl, k.merchandise_orders, 'aov_brl', 0n, 10n ** 18n)
  pair(k.cancellation_rate_pct, k.orders_placed, 'cancellation_rate_pct', 0n, 10000n)
  pair(k.avg_delivery_hours, k.delivery_time_orders, 'avg_delivery_hours', 0n, 10n ** 18n)
  pair(k.on_time_rate_pct, k.on_time_eligible_orders, 'on_time_rate_pct', 0n, 10000n)
  pair(k.avg_review_score, k.reviewed_orders, 'avg_review_score', 100n, 500n)
  if (k.aov_brl && !near(k.aov_brl, cents(k.gmv_brl), BigInt(k.merchandise_orders), 1n)) bad(`${what}.aov_brl`, 'does not match gmv_brl / merchandise_orders')
  if (k.cancellation_rate_pct && !near(k.cancellation_rate_pct, BigInt(k.canceled_orders), BigInt(k.orders_placed), 10000n)) bad(`${what}.cancellation_rate_pct`, 'does not match canceled_orders / orders_placed')
  if (k.on_time_rate_pct && !near(k.on_time_rate_pct, BigInt(k.on_time_orders), BigInt(k.on_time_eligible_orders), 10000n)) bad(`${what}.on_time_rate_pct`, 'does not match on_time_orders / on_time_eligible_orders')
  return k
}

/** Envelope shared by analytics responses: version plus an echo of the requested dates. */
function envelope(o: Obj, what: string, want: DateRange) {
  const r = range(o, what)
  if (r.start_date !== want.start_date || r.end_date !== want.end_date) bad(what, `answered ${r.start_date} to ${r.end_date}, not the requested dates`)
  return str(o.dataset_version, `${what}.dataset_version`)
}

export function parseSummary(v: unknown, want: DateRange): Summary {
  const o = obj(v, 'summary')
  return { dataset_version: envelope(o, 'summary', want), ...want, metrics: kpis(o.metrics, 'summary.metrics') }
}

export function parseTimeseries(v: unknown, want: DateRange, grain: Grain): Timeseries {
  const o = obj(v, 'timeseries')
  const dataset_version = envelope(o, 'timeseries', want)
  if (oneOf(o.grain, ['day', 'week', 'month'], 'timeseries.grain') !== grain) bad('timeseries.grain', 'does not match the request')
  if (!Array.isArray(o.buckets) || o.buckets.length < 1 || o.buckets.length > 366) bad('timeseries.buckets', 'expected 1 to 366 buckets')
  const buckets = (o.buckets as unknown[]).map((b, i) => {
    const bo = obj(b, `timeseries.buckets[${i}]`)
    return { ...range(bo, `timeseries.buckets[${i}]`), metrics: kpis(bo.metrics, `timeseries.buckets[${i}].metrics`) }
  })
  buckets.forEach((b, i) => { if (i > 0 && b.start_date !== buckets[i - 1].end_date) bad('timeseries.buckets', 'buckets are not contiguous') })
  if (buckets[0].start_date !== want.start_date || buckets.at(-1)!.end_date !== want.end_date) bad('timeseries.buckets', 'buckets do not span the requested dates')
  return { dataset_version, ...want, grain, buckets }
}

export function parseCategories(v: unknown, want: DateRange, page: number, pageSize: number): Categories {
  const o = obj(v, 'categories')
  const dataset_version = envelope(o, 'categories', want)
  if (int(o.page, 1, 10000, 'categories.page') !== page || int(o.page_size, 1, 100, 'categories.page_size') !== pageSize) bad('categories', 'page does not match the request')
  if (!Array.isArray(o.items) || o.items.length > pageSize) bad('categories.items', 'expected at most one page of rows')
  const items = (o.items as unknown[]).map((c, i) => {
    const co = obj(c, `categories.items[${i}]`)
    return { category_code: str(co.category_code, 'category_code'), category_label: str(co.category_label, 'category_label'), items_sold: count(co.items_sold, 'items_sold'), gmv_brl: decimal(co.gmv_brl, 'gmv_brl') }
  })
  return { dataset_version, ...want, page, page_size: pageSize, total_items: count(o.total_items, 'categories.total_items'), items }
}

/** Wraps any client so every response is checked against the request that produced it. */
export function validated(api: AnalyticsApi): AnalyticsApi {
  return {
    getDataset: async (s) => parseDataset(await api.getDataset(s)),
    getSummary: async (r, s) => parseSummary(await api.getSummary(r, s), r),
    getTimeseries: async (r, g, s) => parseTimeseries(await api.getTimeseries(r, g, s), r, g),
    getCategories: async (r, p, n, s) => parseCategories(await api.getCategories(r, p, n, s), r, p, n),
  }
}

