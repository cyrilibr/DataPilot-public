import { ApiError } from './errors'
import { createHttpApi, createHttpCatalogApi, createHttpLabApi, createHttpQualityApi } from './http'
import { createApi } from './config'
import { createMockApi } from '../mock/api'
import { buckets, summaryMetrics, categories, GAP, COVERAGE } from '../mock/data'

const res = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers }))

test('http client builds contract URLs', async () => {
  const f = vi.fn(() => res(200, {}))
  const api = createHttpApi('http://x:8000/', f as unknown as typeof fetch)
  await api.getTimeseries({ start_date: '2018-01-08', end_date: '2018-01-09' }, 'week')
  await api.getCategories({ start_date: '2018-01-08', end_date: '2018-01-09' }, 2, 25)
  expect((f.mock.calls as unknown as string[][])[0][0]).toBe('http://x:8000/api/v1/timeseries?start_date=2018-01-08&end_date=2018-01-09&grain=week')
  expect((f.mock.calls as unknown as string[][])[1][0]).toContain('page=2&page_size=25')
})

test('http client maps the error envelope', async () => {
  const body = { error: { code: 'DATA_UNAVAILABLE', message: 'Analytics are temporarily unavailable.', request_id: 'r-1' } }
  const api = createHttpApi('http://x', (() => res(503, body, { 'X-Request-ID': 'r-1' })) as unknown as typeof fetch)
  const e = await api.getDataset().catch((x) => x as ApiError)
  expect(e).toBeInstanceOf(ApiError)
  expect(e).toMatchObject({ status: 503, code: 'DATA_UNAVAILABLE', requestId: 'r-1', unavailable: true })
})

test('http client reports network failure as unavailable', async () => {
  const api = createHttpApi('http://x', (() => Promise.reject(new TypeError('fail'))) as unknown as typeof fetch)
  await expect(api.getDataset()).rejects.toMatchObject({ code: 'NETWORK_ERROR', unavailable: true })
})

test('mode selection', () => {
  expect(createApi({}, '').mode).toBe('mock')
  expect(createApi({ VITE_API_MODE: 'real' }, '').mode).toBe('real')
})

test('mock data: half-open buckets reconcile with the summary and categories', () => {
  const s = { start: '2018-03-07', end: '2018-04-10' }
  const b = buckets(s.start, s.end, 'week')
  expect(b[0].start_date).toBe(s.start)
  expect(b.at(-1)!.end_date).toBe(s.end)
  b.slice(1).forEach((x, i) => expect(x.start_date).toBe(b[i].end_date))
  const total = summaryMetrics(s.start, s.end)
  expect(b.reduce((n, x) => n + x.metrics.orders_placed, 0)).toBe(total.orders_placed)
  const cents = (v: string) => Number(v.replace('.', ''))
  expect(categories(s.start, s.end).reduce((n, c) => n + cents(c.gmv_brl), 0)).toBe(cents(total.gmv_brl))
})

test('mock data: zero-volume window has zero sums and null ratios', () => {
  const m = summaryMetrics(GAP.start_date, GAP.end_date)
  expect(m).toMatchObject({ orders_placed: 0, gmv_brl: '0.00', aov_brl: null, cancellation_rate_pct: null, avg_review_score: null })
  expect(categories(GAP.start_date, GAP.end_date)).toEqual([])
})

test('mock api validates ranges and returns an empty page past the end', async () => {
  const api = createMockApi(undefined, { latency: 0 })
  await expect(api.getSummary({ start_date: '2010-01-01', end_date: '2010-02-01' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  const c = await api.getCategories({ start_date: COVERAGE.start_date, end_date: '2017-03-01' }, 99, 10)
  expect(c.items).toEqual([])
})

describe('non-success metadata is narrowed at the transport boundary', () => {
  const fail = (body: unknown, headers: Record<string, string> = {}, status = 503) =>
    createHttpApi('http://x', (() => res(status, body, headers)) as unknown as typeof fetch).getDataset().catch((x) => x as ApiError)

  test.each([
    ['object request_id', { error: { code: 'DATA_UNAVAILABLE', message: 'm', request_id: { a: 1 } } }],
    ['array request_id', { error: { code: 'DATA_UNAVAILABLE', message: 'm', request_id: ['r'] } }],
    ['null request_id', { error: { code: 'DATA_UNAVAILABLE', message: 'm', request_id: null } }],
    ['empty request_id', { error: { code: 'DATA_UNAVAILABLE', message: 'm', request_id: '  ' } }],
  ])('%s falls back to the header ID', async (_n, body) => {
    const e = await fail(body, { 'X-Request-ID': 'hdr-1' })
    expect(e).toMatchObject({ status: 503, code: 'DATA_UNAVAILABLE', message: 'm', requestId: 'hdr-1' })
  })

  test.each([
    ['object message', { a: 1 }],
    ['array message', ['x']],
    ['null message', null],
    ['empty message', ''],
  ])('%s falls back to the safe message', async (_n, message) => {
    const e = await fail({ error: { code: 'DATA_UNAVAILABLE', message, request_id: 'r-1' } })
    expect(e).toMatchObject({ code: 'DATA_UNAVAILABLE', message: 'The API request failed.', requestId: 'r-1' })
  })

  test.each([
    ['error is an array', { error: ['x'] }],
    ['error is null', { error: null }],
    ['error is a string', { error: 'boom' }],
    ['body is an array', [1]],
    ['body is null', null],
  ])('%s yields the safe defaults and keeps the header ID', async (_n, body) => {
    const e = await fail(body, { 'X-Request-ID': 'hdr-2' }, 500)
    expect(e).toMatchObject({ status: 500, code: 'INTERNAL_ERROR', message: 'The API request failed.', requestId: 'hdr-2' })
  })

  test('valid string body ID wins over the header and a non-string code falls back', async () => {
    expect(await fail({ error: { code: 'NOT_FOUND', message: 'gone', request_id: 'body-1' } }, { 'X-Request-ID': 'hdr-3' }, 404))
      .toMatchObject({ code: 'NOT_FOUND', message: 'gone', requestId: 'body-1' })
    expect(await fail({ error: { code: { x: 1 }, message: 'm' } })).toMatchObject({ code: 'INTERNAL_ERROR', message: 'm' })
  })

  test('an empty or non-JSON error body keeps the safe defaults and the header ID', async () => {
    const f = (() => Promise.resolve(new Response('', { status: 503, headers: { 'X-Request-ID': 'hdr-4' } }))) as unknown as typeof fetch
    expect(await createHttpApi('http://x', f).getDataset().catch((x) => x)).toMatchObject({ status: 503, code: 'INTERNAL_ERROR', message: 'The API request failed.', requestId: 'hdr-4' })
  })

  test('the other transports sharing createGet are narrowed the same way', async () => {
    const f = (() => res(503, { error: { code: 'DATA_UNAVAILABLE', message: { x: 1 }, request_id: ['r'] } }, { 'X-Request-ID': 'hdr-5' })) as unknown as typeof fetch
    expect(await createHttpQualityApi('http://x', f).getSummary().catch((x) => x)).toMatchObject({ code: 'DATA_UNAVAILABLE', message: 'The API request failed.', requestId: 'hdr-5' })
    expect(await createHttpCatalogApi('http://x', f).getSummary().catch((x) => x)).toMatchObject({ code: 'DATA_UNAVAILABLE', requestId: 'hdr-5' })
    expect(await createHttpLabApi('http://x', f).getComparison().catch((x) => x)).toMatchObject({ code: 'DATA_UNAVAILABLE', requestId: 'hdr-5' })
  })

  test('a caller abort still propagates untouched', async () => {
    const ac = new AbortController()
    ac.abort()
    const f = (() => Promise.reject(new DOMException('Aborted', 'AbortError'))) as unknown as typeof fetch
    await expect(createHttpApi('http://x', f).getDataset(ac.signal)).rejects.toMatchObject({ name: 'AbortError' })
  })
})
