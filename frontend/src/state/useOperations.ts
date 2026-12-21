import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ApiError } from '../api/errors'
import {
  OPERATIONS_MAX_RUN_ID,
  OPERATIONS_RESPONSE_MAX_RUNS,
  OPERATIONS_RUN_STATES,
  OPERATIONS_SOURCES,
  OPERATIONS_WINDOW_MAX_RUNS,
  type OperationsApi,
  type OperationsHealth,
  type OperationsPipeline,
  type OperationsPublicationComparison,
  type OperationsRun,
  type OperationsRunState,
  type OperationsSource,
} from '../api/operations-types'
import { compareOperationsPublications, publicationIdentityOf } from '../api/operations-validate'
import { useResource, type Resource } from './useResource'

export { compareOperationsPublications, publicationIdentityOf, type OperationsPublicationComparison }

export interface OperationsRunsFilter {
  state?: OperationsRunState
  source?: OperationsSource
}

export interface EngineeringScope extends OperationsRunsFilter {
  run?: number
}

export const DEFAULT_ENGINEERING_SCOPE: EngineeringScope = {}

const POSITIVE_INT = /^[1-9]\d*$/

function parseRunId(raw: string | undefined): number | undefined {
  if (raw === undefined || !POSITIVE_INT.test(raw)) return undefined
  const n = Number(raw)
  return Number.isSafeInteger(n) && n >= 1 && n <= OPERATIONS_MAX_RUN_ID ? n : undefined
}

function validRunId(v: number | undefined): number | undefined {
  return v !== undefined && Number.isSafeInteger(v) && v >= 1 && v <= OPERATIONS_MAX_RUN_ID ? v : undefined
}

/**
 * Strictly parses `#engineering?state=&source=&run=`.
 * Unknown, repeated, out-of-range, or malformed parameters fall back to their defaults one key at a time.
 */
export function parseEngineeringScope(hash: string): EngineeringScope {
  const q = new URLSearchParams(hash.split('?')[1] ?? '')
  const one = (k: string): string | undefined => {
    const all = q.getAll(k)
    return all.length === 1 ? all[0] : undefined
  }
  const state = OPERATIONS_RUN_STATES.find((s) => s === one('state'))
  const source = OPERATIONS_SOURCES.find((s) => s === one('source'))
  const run = parseRunId(one('run'))
  return {
    ...(state !== undefined ? { state } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(run !== undefined ? { run } : {}),
  }
}

/** Normalizes programmatic Engineering scope updates into strictly valid contract bounds. */
export function normalizeEngineeringScope(s: EngineeringScope): EngineeringScope {
  const state = s.state !== undefined && OPERATIONS_RUN_STATES.includes(s.state) ? s.state : undefined
  const source = s.source !== undefined && OPERATIONS_SOURCES.includes(s.source) ? s.source : undefined
  const run = validRunId(s.run)
  return {
    ...(state !== undefined ? { state } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(run !== undefined ? { run } : {}),
  }
}

/** Canonical `#engineering` hash omitting absent filters and selection. */
export function engineeringHash(scope: EngineeringScope): string {
  const s = normalizeEngineeringScope(scope)
  const q = new URLSearchParams()
  if (s.state) q.set('state', s.state)
  if (s.source) q.set('source', s.source)
  if (s.run !== undefined) q.set('run', String(s.run))
  const query = q.toString()
  return `#engineering${query ? `?${query}` : ''}`
}

/** Filters only the bounded runs (`<= 10`) returned by `/api/v1/operations/pipeline`. Never invents runs or totals. */
export function filterOperationsRuns(
  runs: readonly OperationsRun[],
  filter: OperationsRunsFilter,
): OperationsRun[] {
  return runs.filter(
    (run) =>
      (filter.state === undefined || run.state === filter.state) &&
      (filter.source === undefined || run.source === filter.source),
  )
}

export type UnavailableRunReason =
  | 'pipeline_error'
  | 'ledger_unavailable'
  | 'ledger_empty'
  | 'outside_response_limit'
  | 'not_in_recent_runs'

export type SelectedRunResolution =
  | { status: 'none' }
  | { status: 'loading'; runId: number }
  | { status: 'selected'; run: OperationsRun; hiddenByFilter: boolean }
  | { status: 'unavailable'; runId: number; reason: UnavailableRunReason; message: string }

/**
 * Resolves a URL-selected `run_id` against the loaded bounded `/api/v1/operations/pipeline` response.
 * Never fabricates missing runs and never claims an outside-limit run does not exist in history.
 */
export function resolveSelectedRun(
  pipeline: Pick<Resource<OperationsPipeline>, 'data' | 'error' | 'loading'>,
  selectedRunId: number | undefined,
  filteredRuns: readonly OperationsRun[],
): SelectedRunResolution {
  if (selectedRunId === undefined) return { status: 'none' }
  if (pipeline.loading && !pipeline.data) return { status: 'loading', runId: selectedRunId }
  if (!pipeline.data) {
    return {
      status: 'unavailable',
      runId: selectedRunId,
      reason: 'pipeline_error',
      message: pipeline.error
        ? `Run #${selectedRunId} cannot be loaded because the pipeline endpoint failed.`
        : `Run #${selectedRunId} is not loaded.`,
    }
  }

  const orch = pipeline.data.orchestration
  const found = orch.runs.find((r) => r.run_id === selectedRunId)
  if (found) {
    const hiddenByFilter = !filteredRuns.some((r) => r.run_id === found.run_id)
    return { status: 'selected', run: found, hiddenByFilter }
  }

  if (orch.evidence === 'unavailable') {
    return {
      status: 'unavailable',
      runId: selectedRunId,
      reason: 'ledger_unavailable',
      message: `Run #${selectedRunId} cannot be inspected because the pipeline ledger is ${orch.state}.`,
    }
  }
  if (orch.state === 'empty') {
    return {
      status: 'unavailable',
      runId: selectedRunId,
      reason: 'ledger_empty',
      message: `Run #${selectedRunId} is unavailable because the pipeline ledger holds no runs.`,
    }
  }
  if (orch.window !== null && (orch.window.truncated || orch.window.runs > orch.runs.length)) {
    return {
      status: 'unavailable',
      runId: selectedRunId,
      reason: 'outside_response_limit',
      message: `Run #${selectedRunId} is not among the newest ${OPERATIONS_RESPONSE_MAX_RUNS} returned runs (recent window limit: ${OPERATIONS_WINDOW_MAX_RUNS}).`,
    }
  }
  return {
    status: 'unavailable',
    runId: selectedRunId,
    reason: 'not_in_recent_runs',
    message: `Run #${selectedRunId} was not found in the recent orchestration runs.`,
  }
}

/** True when an Operations endpoint answered with the default-disabled backend's `404 NOT_FOUND`. */
export function isOperationsDisabledError(error: ApiError | undefined): boolean {
  return error !== undefined && error.status === 404 && error.code === 'NOT_FOUND'
}

/**
 * Independent observation and generation timestamps carried across `/health` and `/pipeline`.
 * Separate caches refresh on independent timers and are never collapsed into a single snapshot time.
 */
export interface OperationsObservationTimestamps {
  healthGeneratedAt: string | null
  pipelineGeneratedAt: string | null
  readinessObservedAt: string | null
  healthPublicationObservedAt: string | null
  componentsObservedAt: string | null
  qualityObservedAt: string | null
  healthOrchestrationObservedAt: string | null
  pipelinePublicationObservedAt: string | null
  dbtEvidenceObservedAt: string | null
  pipelineOrchestrationObservedAt: string | null
}

export function observationTimestampsOf(
  health: OperationsHealth | undefined,
  pipeline: OperationsPipeline | undefined,
): OperationsObservationTimestamps {
  return {
    healthGeneratedAt: health?.generated_at ?? null,
    pipelineGeneratedAt: pipeline?.generated_at ?? null,
    readinessObservedAt: health?.readiness.observed_at ?? null,
    healthPublicationObservedAt: health?.publication.observed_at ?? null,
    componentsObservedAt: health?.components.observed_at ?? null,
    qualityObservedAt: health?.quality.observed_at ?? null,
    healthOrchestrationObservedAt: health?.orchestration.observed_at ?? null,
    pipelinePublicationObservedAt: pipeline?.publication.observed_at ?? null,
    dbtEvidenceObservedAt: pipeline?.dbt_evidence.observed_at ?? null,
    pipelineOrchestrationObservedAt: pipeline?.orchestration.observed_at ?? null,
  }
}

export interface UseOperationsOptions {
  /** Load `/api/v1/operations/health`. Defaults to `true` when `api` is provided. */
  health?: boolean
  /** Load `/api/v1/operations/pipeline`. Defaults to `true` when `api` is provided. */
  pipeline?: boolean
}

export interface OperationsState {
  scope: EngineeringScope
  filter: OperationsRunsFilter
  health: Resource<OperationsHealth>
  pipeline: Resource<OperationsPipeline>
  healthDisabled: boolean
  pipelineDisabled: boolean
  operationsDisabled: boolean
  timestamps: OperationsObservationTimestamps
  /** Non-atomic microsecond comparison of `/health` and `/pipeline` publication identities. */
  publicationComparison: OperationsPublicationComparison
  /** Runs matching `filter` within the bounded `<= 10` runs returned by `/pipeline`. */
  filteredRuns: OperationsRun[] | undefined
  selectedRun: SelectedRunResolution
  setFilter: (patch: Partial<OperationsRunsFilter>) => void
  clearFilters: () => void
  selectRun: (runId: number | undefined) => void
  reloadHealth: () => void
  reloadPipeline: () => void
  reloadAll: () => void
}

const onEngineeringRoute = () => window.location.hash.split('?')[0] === '#engineering'

/**
 * Operations state hook for Engineering and Monitoring.
 * Keeps `/health` and `/pipeline` independently loadable and retryable with manual refresh only
 * (no automatic polling), preserves independent `observed_at` instants and non-atomic publication
 * comparisons, and binds Engineering run selection and filters to `#engineering?...` only while on
 * the Engineering route.
 */
export function useOperations(
  api: OperationsApi | undefined,
  options: UseOperationsOptions = {},
): OperationsState {
  const loadHealth = api !== undefined && (options.health ?? true)
  const loadPipeline = api !== undefined && (options.pipeline ?? true)

  const [scope, setScope] = useState<EngineeringScope>(() =>
    onEngineeringRoute() ? parseEngineeringScope(window.location.hash) : DEFAULT_ENGINEERING_SCOPE,
  )
  const scopeRef = useRef(scope)
  useEffect(() => {
    scopeRef.current = scope
  }, [scope])

  const health = useResource(
    loadHealth ? (signal) => api.getHealth(signal) : null,
    loadHealth ? 'operations:health' : 'operations:health:idle',
  )
  const pipeline = useResource(
    loadPipeline ? (signal) => api.getPipeline(signal) : null,
    loadPipeline ? 'operations:pipeline' : 'operations:pipeline:idle',
  )

  const commit = useCallback((updater: (prev: EngineeringScope) => EngineeringScope, push: boolean) => {
    const next = normalizeEngineeringScope(updater(scopeRef.current))
    if (onEngineeringRoute()) {
      const hash = engineeringHash(next)
      if (window.location.hash !== hash) {
        window.history[push ? 'pushState' : 'replaceState'](window.history.state, '', hash)
      }
    }
    scopeRef.current = next
    setScope(next)
  }, [])

  const setFilter = useCallback(
    (patch: Partial<OperationsRunsFilter>) => commit((s) => ({ ...s, ...patch }), false),
    [commit],
  )
  const clearFilters = useCallback(
    () => commit((s) => ({ run: s.run }), false),
    [commit],
  )
  const selectRun = useCallback(
    (run: number | undefined) => commit((s) => ({ ...s, run }), true),
    [commit],
  )

  useEffect(() => {
    const syncFromHash = () => {
      if (!onEngineeringRoute()) return
      const next = parseEngineeringScope(window.location.hash)
      if (engineeringHash(scopeRef.current) === engineeringHash(next)) return
      scopeRef.current = next
      setScope(next)
    }
    window.addEventListener('hashchange', syncFromHash)
    window.addEventListener('popstate', syncFromHash)
    return () => {
      window.removeEventListener('hashchange', syncFromHash)
      window.removeEventListener('popstate', syncFromHash)
    }
  }, [])

  const filter = useMemo<OperationsRunsFilter>(
    () => ({
      ...(scope.state !== undefined ? { state: scope.state } : {}),
      ...(scope.source !== undefined ? { source: scope.source } : {}),
    }),
    [scope.state, scope.source],
  )

  const filteredRuns = useMemo(
    () => (pipeline.data ? filterOperationsRuns(pipeline.data.orchestration.runs, filter) : undefined),
    [pipeline.data, filter],
  )

  const selectedRun = useMemo(
    () => resolveSelectedRun(pipeline, scope.run, filteredRuns ?? []),
    [pipeline, scope.run, filteredRuns],
  )

  const timestamps = useMemo(
    () => observationTimestampsOf(health.data, pipeline.data),
    [health.data, pipeline.data],
  )

  const publicationComparison = useMemo(
    () =>
      compareOperationsPublications(
        health.data ? publicationIdentityOf(health.data) : undefined,
        pipeline.data ? publicationIdentityOf(pipeline.data) : undefined,
      ),
    [health.data, pipeline.data],
  )

  const healthDisabled = isOperationsDisabledError(health.error)
  const pipelineDisabled = isOperationsDisabledError(pipeline.error)
  const operationsDisabled = healthDisabled || pipelineDisabled

  const { reload: reloadHealthRaw } = health
  const { reload: reloadPipelineRaw } = pipeline
  const reloadHealth = useCallback(() => {
    if (loadHealth) reloadHealthRaw()
  }, [loadHealth, reloadHealthRaw])
  const reloadPipeline = useCallback(() => {
    if (loadPipeline) reloadPipelineRaw()
  }, [loadPipeline, reloadPipelineRaw])
  const reloadAll = useCallback(() => {
    if (loadHealth) reloadHealthRaw()
    if (loadPipeline) reloadPipelineRaw()
  }, [loadHealth, loadPipeline, reloadHealthRaw, reloadPipelineRaw])

  return {
    scope,
    filter,
    health,
    pipeline,
    healthDisabled,
    pipelineDisabled,
    operationsDisabled,
    timestamps,
    publicationComparison,
    filteredRuns,
    selectedRun,
    setFilter,
    clearFilters,
    selectRun,
    reloadHealth,
    reloadPipeline,
    reloadAll,
  }
}
