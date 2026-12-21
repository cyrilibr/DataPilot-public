import { useCallback, useState } from 'react'
import { ApiError } from '../api/errors'
import type { AnalyticsApi, Categories, Dataset, Grain, Summary, Timeseries } from '../api/types'
import { addDays, diffDays, MAX_DAYS } from '../lib/dates'
import { useResource } from './useResource'

export interface Range { start: string; endInclusive: string }
export const PAGE_SIZES = [10, 25, 50] as const
/** Dataset refreshes allowed per load before giving up on a snapshot that keeps changing. */
export const MAX_SNAPSHOT_RETRIES = 2

export interface Overview { dataset: Dataset; range: Range; summary: Summary; timeseries: Timeseries }

const changed = () => new ApiError(0, 'SNAPSHOT_CHANGED', 'The dataset was republished while loading. Try again.')

/** True when a 422 can be explained by a republish: metadata differs from what the request was built on. */
const republished = async (api: AnalyticsApi, was: Dataset, signal: AbortSignal) => {
  const now = await api.getDataset(signal)
  return now.dataset_version !== was.dataset_version || now.coverage.start_date !== was.coverage.start_date || now.coverage.end_date !== was.coverage.end_date
}
const isInvalid = (e: unknown) => e instanceof ApiError && e.code === 'VALIDATION_ERROR'

const inCoverage = (r: Range, c: Dataset['coverage']) => {
  const end = addDays(r.endInclusive, 1)
  return r.start >= c.start_date && r.start < end && end <= c.end_date && diffDays(r.start, end) <= MAX_DAYS
}

/**
 * Dataset first, then summary and series for one snapshot. If a response belongs to another snapshot the
 * dataset is refreshed and everything restarts (bounded); a range outside new coverage falls back to its default.
 * A 422 restarts only if the metadata really changed; otherwise the request is invalid and the error is surfaced.
 */
export async function loadOverview(api: AnalyticsApi, selected: Range | undefined, grain: Grain, signal: AbortSignal): Promise<Overview> {
  for (let attempt = 0; attempt <= MAX_SNAPSHOT_RETRIES; attempt++) {
    const dataset = await api.getDataset(signal)
    const def = { start: dataset.default_range.start_date, endInclusive: addDays(dataset.default_range.end_date, -1) }
    const range = selected && inCoverage(selected, dataset.coverage) ? selected : def
    const q = { start_date: range.start, end_date: addDays(range.endInclusive, 1) }
    let summary: Summary, timeseries: Timeseries
    try {
      ;[summary, timeseries] = await Promise.all([api.getSummary(q, signal), api.getTimeseries(q, grain, signal)])
    } catch (e) {
      if (isInvalid(e) && (await republished(api, dataset, signal))) continue
      throw e
    }
    if (summary.dataset_version === dataset.dataset_version && timeseries.dataset_version === dataset.dataset_version) return { dataset, range, summary, timeseries }
  }
  throw changed()
}

export async function loadCategories(api: AnalyticsApi, dataset: Dataset, range: Range, page: number, pageSize: number, signal: AbortSignal): Promise<Categories> {
  let res: Categories
  try {
    res = await api.getCategories({ start_date: range.start, end_date: addDays(range.endInclusive, 1) }, page, pageSize, signal)
  } catch (e) {
    if (isInvalid(e) && (await republished(api, dataset, signal))) throw changed() // the hook then restarts from fresh metadata
    throw e
  }
  if (res.dataset_version !== dataset.dataset_version) throw changed()
  return res
}

export function useDashboard(api: AnalyticsApi) {
  const [selected, setSelected] = useState<Range>()
  const [grain, setGrain] = useState<Grain>('day')
  const [pageSize, setPageSize] = useState<number>(PAGE_SIZES[0])
  const [pageAt, setPageAt] = useState({ page: 1, scope: '' })

  const overview = useResource((s) => loadOverview(api, selected, grain, s), `${selected?.start}|${selected?.endInclusive}|${grain}`)
  const ov = overview.data

  // Pagination belongs to one snapshot, range and page size; any change in them returns to page 1.
  const scope = ov ? `${ov.dataset.dataset_version}|${ov.range.start}|${ov.range.endInclusive}|${pageSize}` : ''
  const page = pageAt.scope === scope ? pageAt.page : 1
  const setPage = useCallback((p: number) => setPageAt({ page: p, scope }), [scope])

  const cats = useResource(ov ? (s) => loadCategories(api, ov.dataset, ov.range, page, pageSize, s) : null, `${scope}|${page}`)

  // A snapshot change seen only by categories restarts the whole overview, bounded by the next retry.
  const [recoveries, setRecoveries] = useState(0)
  const snapshotChanged = cats.error?.code === 'SNAPSHOT_CHANGED'
  const recovering = snapshotChanged && recoveries < MAX_SNAPSHOT_RETRIES
  const [handled, setHandled] = useState<unknown>()
  if (recovering && handled !== cats.error) { // derived-state update during render, once per error
    setHandled(cats.error)
    setRecoveries(recoveries + 1)
    overview.reload()
  }
  if (cats.data && recoveries !== 0) setRecoveries(0)

  const retryAll = useCallback(() => { setRecoveries(0); overview.reload(); cats.reload() }, [overview, cats])
  const changeRange = useCallback((r: Range) => setSelected(r), [])
  const changePageSize = useCallback((n: number) => setPageSize(n), [])

  const known = ov ?? overview.last
  return {
    dataset: known?.dataset,
    range: ov?.range ?? selected ?? overview.last?.range,
    grain, setGrain, pageSize, changePageSize, page, setPage, changeRange,
    overview: { data: ov, error: overview.error, loading: overview.loading, reload: overview.reload },
    categories: { data: cats.data, error: recovering ? undefined : cats.error, loading: cats.loading || recovering, reload: retryAll },
  }
}
