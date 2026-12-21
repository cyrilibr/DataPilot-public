import { useCallback, useEffect, useState } from 'react'
import { ApiError } from '../api/errors'
import { LAB_MODELS, LAB_SPLITS, type LabApi, type LabBacktest, type LabComparison, type LabModel, type LabSplit } from '../api/lab-types'
import type { HeatMetric } from '../lib/labChart'
import { MAX_SNAPSHOT_RETRIES } from './useDashboard'
import { useResource } from './useResource'

const changed = () => new ApiError(0, 'SNAPSHOT_CHANGED', 'The Forecasting Lab run changed while loading. Try again.')

/**
 * One backtest for one run, model and split. A 503 may mean the run was republished (the server answers a well-formed but
 * superseded run_id with 503), so the comparison is re-read: a different run becomes SNAPSHOT_CHANGED, the same run keeps the 503.
 */
export async function loadBacktest(api: LabApi, cmp: LabComparison, model: LabModel, split: LabSplit, signal: AbortSignal): Promise<LabBacktest> {
  try {
    return await api.getBacktest(cmp, model, split, signal)
  } catch (e) {
    if (e instanceof ApiError && e.code === 'DATA_UNAVAILABLE') {
      const now = await api.getComparison(signal).catch((x: unknown) => { if (signal.aborted) throw x; throw e })
      if (now.identity.run_id !== cmp.identity.run_id) throw changed()
    }
    throw e
  }
}

/** The analytical selection. `fold` is 0-based here and 1-based in the URL. A week is a fold and a lead together. */
export interface LabScope { split: LabSplit; model?: LabModel; fold: number | null; lead: number | null; metric: HeatMetric }
const METRIC_KEYS: HeatMetric[] = ['mae', 'wape_pct', 'coverage']

/**
 * Reads the selection from `#forecasting?…`. Only known values are accepted; anything else (unknown, repeated, out of range)
 * falls back to the default. The run is deliberately not in the URL: a link always opens the currently published run.
 */
export function parseScope(hash: string): LabScope {
  const q = new URLSearchParams(hash.split('?')[1] ?? '')
  const one = (k: string) => { const v = q.getAll(k); return v.length === 1 ? v[0] : undefined }
  const int = (k: string, max: number) => { const v = one(k); return v !== undefined && /^[1-9]\d?$/.test(v) && +v <= max ? +v : null }
  const fold = int('fold', 99)
  return {
    split: LAB_SPLITS.find((s) => s === one('split')) ?? 'validation',
    model: LAB_MODELS.find((m) => m === one('model')),
    fold: fold === null ? null : fold - 1,
    lead: int('lead', 8),
    metric: METRIC_KEYS.find((m) => m === one('metric')) ?? 'mae',
  }
}

/** The non-default parts of a selection, for the URL. Holds no question, identifier or credential. */
export function scopeQuery(s: LabScope): string {
  const q = new URLSearchParams()
  if (s.split !== 'validation') q.set('split', s.split)
  if (s.model) q.set('model', s.model)
  if (s.fold !== null) q.set('fold', String(s.fold + 1))
  if (s.lead !== null) q.set('lead', String(s.lead))
  if (s.metric !== 'mae') q.set('metric', s.metric)
  return q.toString()
}

const onLabRoute = () => window.location.hash.split('?')[0] === '#forecasting'

let seq = 0
export function useLab(api: LabApi) {
  // Each fetched comparison gets a sequence number so a reload of the same run still restarts its panels.
  const comparison = useResource((s) => api.getComparison(s).then((c) => ({ c, seq: ++seq })), 'comparison')
  const cmp = comparison.data?.c
  const [scope, setScope] = useState<LabScope>(() => parseScope(window.location.hash))
  const model = scope.model ?? cmp?.identity.selected
  const split = scope.split
  // A fold that the current split does not have (a tampered link, a shorter run) is no selection at all.
  const fold = cmp && scope.fold !== null && scope.fold < cmp[split].fold_count ? scope.fold : null
  const lead = scope.lead

  const backtest = useResource(cmp && model ? (s) => loadBacktest(api, cmp, model, split, s) : null, `${cmp?.identity.run_id}|${comparison.data?.seq}|${model}|${split}`)

  // A run change seen only by a panel discards the panels and re-reads the comparison, bounded.
  const [recoveries, setRecoveries] = useState(0)
  const [handled, setHandled] = useState<unknown>()
  const recovering = backtest.error?.code === 'SNAPSHOT_CHANGED' && recoveries < MAX_SNAPSHOT_RETRIES
  if (recovering && handled !== backtest.error) { // derived-state update during render, once per error
    setHandled(backtest.error)
    setRecoveries(recoveries + 1)
    comparison.reload()
  }
  if (backtest.data && recoveries !== 0) setRecoveries(0)

  // Stale: the published run changed during this session. The page now shows the new run only, and says so.
  const [runs, setRuns] = useState<{ last?: string; from?: string }>({})
  const runId = cmp?.identity.run_id
  if (runId && runId !== runs.last) setRuns({ last: runId, from: runs.last ?? runs.from })

  // The selection lives in the URL (replaceState: one history entry per visit, not per click). Written only once a run
  // is loaded, so a fold from a link is checked against the run before it is dropped or kept.
  const query = scopeQuery({ ...scope, fold })
  useEffect(() => {
    if (!cmp || !onLabRoute()) return
    const next = `#forecasting${query ? `?${query}` : ''}`
    if (window.location.hash !== next) window.history.replaceState(window.history.state, '', next)
  }, [cmp, query])
  // A link edited or pasted while the Lab is open is read again.
  useEffect(() => {
    const read = () => { if (onLabRoute()) setScope(parseScope(window.location.hash)) }
    window.addEventListener('hashchange', read)
    return () => window.removeEventListener('hashchange', read)
  }, [])

  const reload = comparison.reload
  const retry = useCallback(() => { setRecoveries(0); reload() }, [reload])
  const patch = useCallback((p: Partial<LabScope>) => setScope((s) => ({ ...s, ...p })), [])
  return {
    comparison: { data: cmp, error: comparison.error, loading: comparison.loading, last: comparison.last?.c },
    model, split, fold, lead, metric: scope.metric,
    /** The run this page showed before the current one, when the published run changed during the session. */
    previousRun: runs.from,
    setModel: useCallback((m: LabModel) => patch({ model: m }), [patch]),
    // Folds belong to a split (the tail has one), so a split change drops the fold; a lead means the same on both.
    setSplit: useCallback((s: LabSplit) => setScope((c) => (c.split === s ? c : { ...c, split: s, fold: null })), []),
    setFold: useCallback((f: number | null) => patch({ fold: f }), [patch]),
    setLead: useCallback((l: number | null) => patch({ lead: l }), [patch]),
    setMetric: useCallback((m: HeatMetric) => patch({ metric: m }), [patch]),
    /** Model and lead together, as a matrix cell selects them. The fold is kept, so with a fold this selects one week. */
    selectCell: useCallback((m: LabModel, l: number) => patch({ model: m, lead: l }), [patch]),
    selectWeek: useCallback((f: number, l: number) => patch({ fold: f, lead: l }), [patch]),
    // Data is only ever for the current run, model and split: useResource drops anything keyed differently.
    backtest: { data: backtest.data, error: recovering ? undefined : backtest.error, loading: backtest.loading || recovering },
    retry,
  }
}
export type Lab = ReturnType<typeof useLab>
