import { act, renderHook, waitFor } from '@testing-library/react'
import { ApiError } from '../api/errors'
import type { AnalyticsApi } from '../api/types'
import { validated } from '../api/validate'
import { createMockApi } from '../mock/api'
import { loadCategories, loadOverview, MAX_SNAPSHOT_RETRIES, useDashboard } from './useDashboard'

const base = () => createMockApi(undefined, { latency: 0 })
const stub = (o: Partial<AnalyticsApi>): AnalyticsApi => ({ ...base(), ...o })
const signal = new AbortController().signal
const deferred = <T,>() => { let resolve!: (v: T) => void; const promise = new Promise<T>((r) => { resolve = r }); return { promise, resolve } }

test('out-of-order responses never replace the newest selection, and stale data is never shown', async () => {
  const api = base()
  const slow = deferred<void>()
  const wrapped = stub({
    getTimeseries: async (r, g, s) => { if (g === 'week') await slow.promise; return api.getTimeseries(r, g, s) },
  })
  const { result } = renderHook(() => useDashboard(validated(wrapped)))
  await waitFor(() => expect(result.current.overview.data?.timeseries.grain).toBe('day'))
  act(() => result.current.setGrain('week'))
  expect(result.current.overview.data).toBeUndefined() // day data is not offered under the week selection
  act(() => result.current.setGrain('month'))
  await waitFor(() => expect(result.current.overview.data?.timeseries.grain).toBe('month'))
  await act(async () => { slow.resolve(); await Promise.resolve() })
  expect(result.current.overview.data?.timeseries.grain).toBe('month')
})

test('a failure after a success is surfaced, hides old metrics and can be retried', async () => {
  const api = base()
  let fail = false
  const { result } = renderHook(() => useDashboard(validated(stub({
    getSummary: (r, s) => (fail ? Promise.reject(new ApiError(503, 'DATA_UNAVAILABLE', 'down', 'r-9')) : api.getSummary(r, s)),
  }))))
  await waitFor(() => expect(result.current.overview.data).toBeDefined())
  fail = true
  act(() => result.current.setGrain('week'))
  await waitFor(() => expect(result.current.overview.error?.code).toBe('DATA_UNAVAILABLE'))
  expect(result.current.overview.data).toBeUndefined()
  expect(result.current.dataset).toBeDefined() // filter bounds survive
  fail = false
  act(() => result.current.overview.reload())
  await waitFor(() => expect(result.current.overview.data?.timeseries.grain).toBe('week'))
  expect(result.current.overview.error).toBeUndefined()
})

test('category failure after success is surfaced with retry', async () => {
  const api = base()
  let fail = false
  const { result } = renderHook(() => useDashboard(validated(stub({
    getCategories: (r, p, n, s) => (fail ? Promise.reject(new ApiError(500, 'INTERNAL_ERROR', 'boom')) : api.getCategories(r, p, n, s)),
  }))))
  await waitFor(() => expect(result.current.categories.data).toBeDefined())
  fail = true
  act(() => result.current.setPage(2))
  await waitFor(() => expect(result.current.categories.error?.code).toBe('INTERNAL_ERROR'))
  expect(result.current.categories.data).toBeUndefined()
  fail = false
  act(() => result.current.categories.reload())
  await waitFor(() => expect(result.current.categories.data?.page).toBe(2))
})

test('snapshot mismatch restarts from fresh metadata, then gives up after bounded retries', async () => {
  const api = base()
  let datasets = 0
  const drifting = stub({
    getDataset: async (s) => { datasets++; return { ...(await api.getDataset(s)), dataset_version: datasets === 1 ? 'old' : 'new' } },
    getSummary: async (r, s) => ({ ...(await api.getSummary(r, s)), dataset_version: 'new' }),
    getTimeseries: async (r, g, s) => ({ ...(await api.getTimeseries(r, g, s)), dataset_version: 'new' }),
  })
  const ov = await loadOverview(drifting, undefined, 'day', signal)
  expect(ov.dataset.dataset_version).toBe('new')
  expect(datasets).toBe(2)

  datasets = 0
  const never = stub({ getSummary: async (r, s) => ({ ...(await api.getSummary(r, s)), dataset_version: 'other' }) })
  const spy = vi.spyOn(never, 'getDataset')
  await expect(loadOverview(never, undefined, 'day', signal)).rejects.toMatchObject({ code: 'SNAPSHOT_CHANGED' })
  expect(spy).toHaveBeenCalledTimes(MAX_SNAPSHOT_RETRIES + 1)
})

test('categories from another snapshot are rejected', async () => {
  const api = base()
  const ds = await api.getDataset()
  const odd = stub({ getCategories: async (r, p, n, s) => ({ ...(await api.getCategories(r, p, n, s)), dataset_version: 'other' }) })
  await expect(loadCategories(odd, ds, { start: '2018-06-01', endInclusive: '2018-06-30' }, 1, 10, signal)).rejects.toMatchObject({ code: 'SNAPSHOT_CHANGED' })
})

test('a changed coverage replaces a range that is no longer valid', async () => {
  const api = base()
  const narrowed = stub({
    getDataset: async (s) => {
      const d = await api.getDataset(s)
      return { ...d, coverage: { start_date: '2018-05-01', end_date: '2018-09-04' }, default_range: { start_date: '2018-08-01', end_date: '2018-09-04' } }
    },
  })
  const ov = await loadOverview(narrowed, { start: '2017-03-01', endInclusive: '2017-03-31' }, 'day', signal)
  expect(ov.range).toEqual({ start: '2018-08-01', endInclusive: '2018-09-03' })
  expect(ov.summary.start_date).toBe('2018-08-01')
})

test('drift seen only by categories reloads the overview and returns to page 1', async () => {
  const api = base()
  let drift = false
  let datasets = 0
  const { result } = renderHook(() => useDashboard(validated(stub({
    getDataset: async (s) => { datasets++; return { ...(await api.getDataset(s)), dataset_version: drift ? 'v2' : 'synthetic-demo-1' } },
    getSummary: async (r, s) => ({ ...(await api.getSummary(r, s)), dataset_version: drift ? 'v2' : 'synthetic-demo-1' }),
    getTimeseries: async (r, g, s) => ({ ...(await api.getTimeseries(r, g, s)), dataset_version: drift ? 'v2' : 'synthetic-demo-1' }),
    getCategories: async (r, p, n, s) => ({ ...(await api.getCategories(r, p, n, s)), dataset_version: drift ? 'v2' : 'synthetic-demo-1' }),
  }))))
  await waitFor(() => expect(result.current.overview.data).toBeDefined())
  drift = true // republish happens while categories is in flight
  act(() => result.current.setPage(2))
  await waitFor(() => expect(result.current.overview.data?.dataset.dataset_version).toBe('v2'))
  await waitFor(() => expect(result.current.categories.data?.dataset_version).toBe('v2'))
  expect(result.current.page).toBe(1)
  expect(datasets).toBeGreaterThan(1)
})

// --- HTTP 422 caused by a republish with changed coverage ---
const V2_COVERAGE = { start_date: '2018-05-01', end_date: '2018-09-04' }
const V2_DEFAULT = { start_date: '2018-08-01', end_date: '2018-09-04' }
const unprocessable = () => new ApiError(422, 'VALIDATION_ERROR', 'Provide dates within dataset coverage.', 'r-422')

/** Server whose snapshot flips from v1 to v2 (narrower coverage) once `flip()` is called. */
function republishing() {
  const api = base()
  let v2 = false
  const inside = (r: { start_date: string; end_date: string }) => !v2 || (r.start_date >= V2_COVERAGE.start_date && r.end_date <= V2_COVERAGE.end_date)
  const tag = <T extends { dataset_version: string }>(x: T): T => (v2 ? { ...x, dataset_version: 'v2' } : { ...x, dataset_version: 'synthetic-demo-1' })
  const calls = { dataset: 0, summary: 0, categories: 0 }
  const server = stub({
    getDataset: async (s) => { calls.dataset++; const d = await api.getDataset(s); return v2 ? { ...d, dataset_version: 'v2', coverage: V2_COVERAGE, default_range: V2_DEFAULT } : d },
    getSummary: async (r, s) => { calls.summary++; if (!inside(r)) throw unprocessable(); return tag(await api.getSummary(r, s)) },
    getTimeseries: async (r, g, s) => { if (!inside(r)) throw unprocessable(); return tag(await api.getTimeseries(r, g, s)) },
    getCategories: async (r, p, n, s) => { calls.categories++; if (!inside(r)) throw unprocessable(); return tag(await api.getCategories(r, p, n, s)) },
  })
  return { server, calls, flip: () => { v2 = true } }
}
const march = { start: '2017-03-01', endInclusive: '2017-03-31' }

test('422 after a republish refreshes metadata and recovers on v2 with the default range', async () => {
  const { server, calls, flip } = republishing()
  const first = await loadOverview(validated(server), march, 'day', signal)
  expect(first.dataset.dataset_version).toBe('synthetic-demo-1')
  flip()
  const ov = await loadOverview(validated(server), march, 'day', signal)
  expect(ov.dataset.dataset_version).toBe('v2')
  expect(ov.range).toEqual({ start: '2018-08-01', endInclusive: '2018-09-03' })
  expect(ov.summary.dataset_version).toBe('v2')
  expect(calls.dataset).toBeLessThanOrEqual(4)
})

test('a stale client that still asks for v1 dates gets a 422, then recovers on v2', async () => {
  const { server, flip } = republishing()
  let served = 0
  // The metadata read is cached as v1 once, so the first analytics call is built on old coverage.
  const staleOnce = stub({ ...server, getDataset: async (s) => { served++; const d = await server.getDataset(s); return served === 1 ? { ...d, dataset_version: 'synthetic-demo-1', coverage: { start_date: '2017-01-02', end_date: '2018-09-04' }, default_range: { start_date: '2017-03-01', end_date: '2017-04-01' } } : d } })
  flip()
  const ov = await loadOverview(validated(staleOnce), undefined, 'day', signal)
  expect(ov.dataset.dataset_version).toBe('v2')
  expect(ov.range.start).toBe('2018-08-01')
  expect(served).toBe(3) // v1 metadata, 422 check, fresh restart
})

test('category-only 422 after coverage change restarts the overview, resets the page and shows v2 data', async () => {
  const { server, flip } = republishing()
  const { result } = renderHook(() => useDashboard(validated(server)))
  await waitFor(() => expect(result.current.categories.data).toBeDefined())
  act(() => result.current.changeRange(march))
  await waitFor(() => expect(result.current.categories.data?.start_date).toBe('2017-03-01'))
  act(() => result.current.setPage(2))
  await waitFor(() => expect(result.current.categories.data?.page).toBe(2))
  flip()
  act(() => result.current.setPage(1)) // new categories request hits 422 under v2
  await waitFor(() => expect(result.current.overview.data?.dataset.dataset_version).toBe('v2'))
  await waitFor(() => expect(result.current.categories.data?.dataset_version).toBe('v2'))
  expect(result.current.page).toBe(1)
  expect(result.current.categories.data?.start_date).toBe('2018-08-01')
  expect(result.current.categories.error).toBeUndefined()
})

test('a persistent 422 is surfaced after one metadata check and never retried in a loop', async () => {
  const api = base()
  let datasets = 0
  const invalid = stub({
    getDataset: (s) => { datasets++; return api.getDataset(s) },
    getSummary: () => Promise.reject(unprocessable()),
  })
  await expect(loadOverview(invalid, undefined, 'day', signal)).rejects.toMatchObject({ code: 'VALIDATION_ERROR', requestId: 'r-422' })
  expect(datasets).toBe(2) // load + one check; unchanged metadata means the request itself is invalid

  const ds = await api.getDataset()
  const badCats = stub({ getCategories: () => Promise.reject(unprocessable()) })
  await expect(loadCategories(badCats, ds, { start: '2018-06-01', endInclusive: '2018-06-30' }, 1, 10, signal)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
})

test('the dashboard stops after bounded recoveries when 422s keep following republishes', async () => {
  const api = base()
  let n = 0
  const flapping = stub({
    getDataset: async (s) => { n++; return { ...(await api.getDataset(s)), dataset_version: `v${n}` } },
    getSummary: () => Promise.reject(unprocessable()),
  })
  await expect(loadOverview(flapping, undefined, 'day', signal)).rejects.toMatchObject({ code: 'SNAPSHOT_CHANGED' })
  expect(n).toBe((MAX_SNAPSHOT_RETRIES + 1) * 2)
})
