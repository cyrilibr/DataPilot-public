import { ApiError } from './errors'
import { parseCategories, parseDataset, parseSummary, parseTimeseries, validated } from './validate'
import { createMockApi } from '../mock/api'
import { summaryMetrics } from '../mock/data'
import { createHttpApi } from './http'

const q = { start_date: '2018-03-01', end_date: '2018-03-08' }
const goodSummary = () => ({ dataset_version: 'v', ...q, metrics: summaryMetrics(q.start_date, q.end_date) })
const msg = (f: () => unknown) => { try { f() } catch (e) { return (e as ApiError).code + ': ' + (e as ApiError).message } return 'no error' }

test('accepts contract-shaped payloads', () => {
  expect(parseSummary(goodSummary(), q).metrics.orders_placed).toBeGreaterThan(0)
  expect(parseDataset({ dataset_version: 'synthetic-demo-1', source: 'synthetic', published_at: '2026-01-01T00:00:00Z', currency: 'BRL', coverage: { start_date: '2018-01-08', end_date: '2018-01-09' }, default_range: { start_date: '2018-01-08', end_date: '2018-01-09' } }).currency).toBe('BRL')
})

test.each([
  ['non-object', null, /summary: expected an object/],
  ['float money', { ...goodSummary(), metrics: { ...goodSummary().metrics, gmv_brl: 12.5 } }, /gmv_brl: expected a two-place decimal string/],
  ['negative count', { ...goodSummary(), metrics: { ...goodSummary().metrics, orders_placed: -1 } }, /orders_placed: expected a non-negative integer/],
  ['missing field', { ...goodSummary(), metrics: { orders_placed: 1 } }, /expected/],
  ['wrong echo', { ...goodSummary(), start_date: '2018-03-02' }, /not the requested dates/],
  ['bad date', { ...goodSummary(), end_date: '2018-02-30' }, /YYYY-MM-DD/],
])('rejects %s with a readable BAD_RESPONSE', (_n, payload, re) => {
  const m = msg(() => parseSummary(payload, q))
  expect(m).toMatch(/^BAD_RESPONSE: The API returned unexpected data/)
  expect(m).toMatch(re)
})

test('timeseries and categories check identity and structure', () => {
  const b = (s: string, e: string) => ({ start_date: s, end_date: e, metrics: summaryMetrics(s, e) })
  const ts = { dataset_version: 'v', ...q, grain: 'week', buckets: [b('2018-03-01', '2018-03-05'), b('2018-03-05', '2018-03-08')] }
  expect(parseTimeseries(ts, q, 'week').buckets).toHaveLength(2)
  expect(msg(() => parseTimeseries(ts, q, 'day'))).toMatch(/grain/)
  expect(msg(() => parseTimeseries({ ...ts, buckets: [b('2018-03-01', '2018-03-04'), b('2018-03-05', '2018-03-08')] }, q, 'week'))).toMatch(/contiguous/)
  expect(msg(() => parseTimeseries({ ...ts, buckets: [] }, q, 'week'))).toMatch(/1 to 366/)
  const cats = { dataset_version: 'v', ...q, page: 1, page_size: 10, total_items: 1, items: [{ category_code: 'a', category_label: 'A', items_sold: 1, gmv_brl: '1.00' }] }
  expect(parseCategories(cats, q, 1, 10).items).toHaveLength(1)
  expect(msg(() => parseCategories(cats, q, 2, 10))).toMatch(/page does not match/)
  expect(msg(() => parseCategories({ ...cats, items: [{ category_code: '', category_label: 'A', items_sold: 1, gmv_brl: '1.00' }] }, q, 1, 10))).toMatch(/expected text/)
})

test('validated client turns a malformed HTTP body into BAD_RESPONSE', async () => {
  const http = createHttpApi('http://x', (() => Promise.resolve(new Response(JSON.stringify({ dataset_version: 'v' })))) as unknown as typeof fetch)
  await expect(validated(http).getSummary(q)).rejects.toMatchObject({ code: 'BAD_RESPONSE' })
})

test('the mock client itself satisfies the contract', async () => {
  const api = validated(createMockApi(undefined, { latency: 0 }))
  const ds = await api.getDataset()
  const r = ds.default_range
  await Promise.all([api.getSummary(r), api.getTimeseries(r, 'month'), api.getCategories(r, 1, 50), api.getCategories(r, 99, 10)])
})

test.each([
  ['rate above 100', { cancellation_rate_pct: '100.01' }, /out of range/],
  ['score above 5', { avg_review_score: '5.01' }, /out of range/],
  ['score below 1', { avg_review_score: '0.50' }, /out of range/],
  ['delivered above placed', { delivered_orders: 99999 }, /cannot exceed orders_placed/],
  ['on-time above eligible', { on_time_orders: 99999 }, /cannot exceed on_time_eligible_orders/],
  ['reviewed above delivered', { reviewed_orders: 99999 }, /cannot exceed delivered_orders/],
  ['rate null with orders', { cancellation_rate_pct: null }, /missing although its denominator is positive/],
  ['AOV that is not GMV / orders', { aov_brl: '1.00' }, /does not match gmv_brl/],
  ['wrong cancellation rate', { cancellation_rate_pct: '99.00' }, /does not match canceled_orders/],
])('rejects KPI semantics: %s', (_n, patch, re) => {
  const m = msg(() => parseSummary({ ...goodSummary(), metrics: { ...goodSummary().metrics, ...patch } }, q))
  expect(m).toMatch(/^BAD_RESPONSE/)
  expect(m).toMatch(re)
})

test('accepts zero-volume KPIs (zeros and nulls)', () => {
  const zero = summaryMetrics('2017-02-06', '2017-02-16')
  expect(parseSummary({ dataset_version: 'v', start_date: '2017-02-06', end_date: '2017-02-16', metrics: zero }, { start_date: '2017-02-06', end_date: '2017-02-16' }).metrics.orders_placed).toBe(0)
})
