import { ApiError } from '../api/errors'
import type { AnalyticsApi, Dataset, DateRange } from '../api/types'
import { addDays, validateInclusive } from '../lib/dates'
import { COVERAGE, DATASET_VERSION, GAP, buckets, categories, summaryMetrics } from './data'

export type Scenario = 'error' | 'unavailable' | 'empty' | 'slow'

const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'))
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')) })
  })

export function createMockApi(scenario?: Scenario, opts: { latency?: number } = {}): AnalyticsApi {
  const latency = scenario === 'slow' ? 2500 : (opts.latency ?? 280)
  const rid = 'demo-request-01'
  const dataset: Dataset = {
    dataset_version: DATASET_VERSION, source: 'synthetic', published_at: '2026-01-01T00:00:00Z', currency: 'BRL', coverage: COVERAGE,
    default_range: scenario === 'empty' ? { start_date: GAP.start_date, end_date: GAP.end_date } : { start_date: addDays(COVERAGE.end_date, -90), end_date: COVERAGE.end_date },
  }
  async function guard(r: DateRange | null, signal?: AbortSignal) {
    await wait(latency, signal)
    if (scenario === 'unavailable') throw new ApiError(503, 'DATA_UNAVAILABLE', 'Analytics are temporarily unavailable.', rid)
    if (scenario === 'error' && r) throw new ApiError(500, 'INTERNAL_ERROR', 'An unexpected error occurred.', rid)
    if (r && validateInclusive(r.start_date, addDays(r.end_date, -1), COVERAGE)) throw new ApiError(422, 'VALIDATION_ERROR', 'Provide dates within dataset coverage.', rid)
  }
  const echo = (r: DateRange) => ({ dataset_version: DATASET_VERSION, start_date: r.start_date, end_date: r.end_date })
  return {
    async getDataset(s) { await guard(null, s); return dataset },
    async getSummary(r, s) { await guard(r, s); return { ...echo(r), metrics: summaryMetrics(r.start_date, r.end_date) } },
    async getTimeseries(r, grain, s) { await guard(r, s); return { ...echo(r), grain, buckets: buckets(r.start_date, r.end_date, grain) } },
    async getCategories(r, page, pageSize, s) {
      await guard(r, s)
      const all = categories(r.start_date, r.end_date)
      return { ...echo(r), page, page_size: pageSize, total_items: all.length, items: all.slice((page - 1) * pageSize, page * pageSize) }
    },
  }
}
