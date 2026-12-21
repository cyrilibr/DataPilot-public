import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { OperationsApi, OperationsRunState } from '../api/operations-types'
import { engineeringEvidence } from '../lib/operationsEvidence'
import { useEvidence, useEvidenceSource, useMedia } from '../state/evidence'
import { useOperations } from '../state/useOperations'
import { EngineeringDbtEvidence } from './EngineeringDbtEvidence'
import { EngineeringRunDetail } from './EngineeringRunDetail'
import { EngineeringRuns } from './EngineeringRuns'
import { EngineeringSummary, PublicationComparisonBanner } from './EngineeringSummary'
import { Chip, Skeleton, StateMessage, errorState, restoreFocus } from './ui'

const NARROW = '(min-width: 80rem)'

function EngineeringWorkspace({ api, mode }: { api: OperationsApi; mode: 'mock' | 'real' }) {
  const state = useOperations(api)
  const {
    scope,
    filter,
    health,
    pipeline,
    healthDisabled,
    pipelineDisabled,
    publicationComparison,
    filteredRuns,
    selectedRun,
    setFilter,
    clearFilters,
    selectRun,
    reloadHealth,
    reloadPipeline,
    reloadAll,
  } = state
  const { inspect, open: evidenceOpen, wide: evidenceWide } = useEvidence()
  const dockedEvidence = evidenceOpen && evidenceWide
  const wide = useMedia(NARROW)
  const focusRunTarget = useRef<number | undefined>(undefined)
  const pendingCloseFocus = useRef<number | null>(null)
  const detailHeading = useRef<HTMLHeadingElement>(null)
  const emptyInspectorRef = useRef<HTMLElement>(null)
  const refreshBtnRef = useRef<HTMLButtonElement>(null)
  const stateFilterRef = useRef<HTMLSelectElement>(null)
  const fixture = mode === 'mock'

  const evidenceSource = useMemo(
    () =>
      engineeringEvidence({
        scope,
        filter,
        health: { data: health.data, error: health.error, loading: health.loading },
        pipeline: { data: pipeline.data, error: pipeline.error, loading: pipeline.loading },
        publicationComparison,
        provenance: fixture ? 'mock' : 'api',
      }),
    [
      scope,
      filter,
      health.data,
      health.error,
      health.loading,
      pipeline.data,
      pipeline.error,
      pipeline.loading,
      publicationComparison,
      fixture,
    ],
  )
  useEvidenceSource(evidenceSource)

  const resolvedRunId = selectedRun.status === 'selected' ? selectedRun.run.run_id : undefined
  useEffect(() => {
    const target = focusRunTarget.current
    if (target === undefined) return
    if (wide || scope.run !== target) {
      focusRunTarget.current = undefined
      return
    }
    if (resolvedRunId === target) {
      focusRunTarget.current = undefined
      detailHeading.current?.focus({ preventScroll: true })
      detailHeading.current?.scrollIntoView?.({ block: 'start' })
    }
  }, [scope.run, resolvedRunId, wide])

  const handleSelectRun = useCallback(
    (runId: number) => {
      if (!wide && resolvedRunId === runId) {
        focusRunTarget.current = undefined
        detailHeading.current?.focus({ preventScroll: true })
        detailHeading.current?.scrollIntoView?.({ block: 'start' })
      } else {
        focusRunTarget.current = wide ? undefined : runId
      }
      selectRun(runId)
      inspect(`run:${runId}`, false)
    },
    [wide, resolvedRunId, selectRun, inspect],
  )

  useEffect(() => {
    const closedRunId = pendingCloseFocus.current
    if (closedRunId === null) return
    if (scope.run !== undefined) return
    pendingCloseFocus.current = null
    const runLink = document.querySelector<HTMLElement>(`#engineering-runs a[data-run-id="${closedRunId}"]`)
    restoreFocus(runLink ?? emptyInspectorRef.current)
  }, [scope.run])

  const handleCloseRun = useCallback(() => {
    pendingCloseFocus.current = scope.run ?? -1
    selectRun(undefined)
  }, [scope.run, selectRun])

  const handleRefreshAllFromTransient = useCallback(() => {
    refreshBtnRef.current?.focus({ preventScroll: true })
    reloadAll()
  }, [reloadAll])

  const handlePipelineRetry = useCallback(() => {
    refreshBtnRef.current?.focus({ preventScroll: true })
    if (health.error) reloadAll()
    else reloadPipeline()
  }, [health.error, reloadAll, reloadPipeline])

  const handleClearFilters = useCallback(() => {
    if (stateFilterRef.current) {
      stateFilterRef.current.focus({ preventScroll: true })
    } else {
      refreshBtnRef.current?.focus({ preventScroll: true })
    }
    clearFilters()
  }, [clearFilters])

  const handleToggleState = useCallback(
    (runState: OperationsRunState) => {
      setFilter({ state: scope.state === runState ? undefined : runState })
    },
    [scope.state, setFilter],
  )

  const pipelineErrorView = pipeline.error
    ? pipelineDisabled
      ? {
          kind: 'unavailable' as const,
          message:
            'The server returned 404 NOT_FOUND for /api/v1/operations/pipeline. Operations routes may be disabled, request headers may have been refused, or the route may not exist on this server. No pipeline runs are fabricated.',
        }
      : pipeline.error.code === 'VALIDATION_ERROR' ||
          pipeline.error.code === 'METHOD_NOT_ALLOWED' ||
          pipeline.error.code === 'BAD_RESPONSE'
        ? { kind: 'error' as const, message: pipeline.error.message }
        : errorState(pipeline.error)
    : undefined

  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <h1 className="m-0 text-[26px] font-medium leading-[1.15] tracking-[-0.035em] md:text-[30px]">
            Data Engineering Studio
          </h1>
          <p className="m-0 mt-1 max-w-[82ch] text-[13px] text-ink2">
            Read-only pipeline run history, stage attempts, supervision states, publication attribution, and retained dbt build evidence.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {fixture && <Chip tone="accent" dashed>Fixture data: synthetic operations evidence</Chip>}
          {pipeline.data && (
            <button
              type="button"
              onClick={() => inspect('scope', true)}
              className="rounded-[10px] border border-line bg-panel px-3 py-1.5 text-[13px] font-medium text-ink2 transition hover:bg-hover hover:text-ink"
            >
              Workspace evidence
            </button>
          )}
          <button
            ref={refreshBtnRef}
            type="button"
            onClick={reloadAll}
            className="rounded-[10px] border border-line bg-panel px-3 py-1.5 text-[13px] font-medium text-ink transition hover:bg-hover"
          >
            {pipeline.loading || health.loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>

      <div className="mt-5 grid gap-4">
        {pipeline.loading && !pipeline.data && (
          <div role="status" aria-busy="true" aria-label="Loading pipeline operations" className="grid gap-4">
            <div className="surface rounded-[14px] p-5">
              <Skeleton className="h-5 w-52 max-w-full" />
              <Skeleton className="mt-3 h-16 w-full" />
            </div>
            <div className="surface rounded-[14px] p-5">
              <Skeleton className="h-5 w-48 max-w-full" />
              <Skeleton className="mt-3 h-28 w-full" />
            </div>
            <div className="surface rounded-[14px] p-5">
              <Skeleton className="h-5 w-44 max-w-full" />
              <Skeleton className="mt-3 h-40 w-full" />
            </div>
          </div>
        )}

        {!pipeline.loading && pipelineErrorView && pipeline.error && (
          <>
            {health.data && (
              <PublicationComparisonBanner
                comparison={publicationComparison}
                health={{ data: health.data, error: health.error, loading: health.loading }}
                pipeline={{ data: pipeline.data, error: pipeline.error, loading: pipeline.loading }}
                healthDisabled={healthDisabled}
                onReloadHealth={reloadHealth}
                onReloadAll={handleRefreshAllFromTransient}
              />
            )}
            <section aria-label="Pipeline operations status" className="surface min-w-0 rounded-[14px] p-5">
              <StateMessage
                {...pipelineErrorView}
                title={
                  pipelineDisabled
                    ? 'Operations routes are disabled or unavailable'
                    : 'Pipeline operations could not be loaded'
                }
                requestId={pipeline.error.requestId}
                onRetry={handlePipelineRetry}
                compact
              />
            </section>
          </>
        )}

        {!pipeline.loading && pipeline.data && (
          <>
            <EngineeringSummary
              pipeline={pipeline.data}
              health={{ data: health.data, error: health.error, loading: health.loading }}
              healthDisabled={healthDisabled}
              publicationComparison={publicationComparison}
              mode={mode}
              activeState={scope.state}
              onToggleState={handleToggleState}
              onSelectRun={handleSelectRun}
              onReloadHealth={reloadHealth}
              onReloadAll={handleRefreshAllFromTransient}
              onInspect={(itemId) => inspect(itemId, true)}
            />

            <div
              className={`grid items-start gap-4 ${
                dockedEvidence
                  ? '2xl:grid-cols-[minmax(0,24rem)_minmax(0,1fr)]'
                  : 'xl:grid-cols-[minmax(0,25rem)_minmax(0,1fr)]'
              }`}
            >
              <EngineeringRuns
                scope={scope}
                orchestration={pipeline.data.orchestration}
                filteredRuns={filteredRuns ?? []}
                stateFilterRef={stateFilterRef}
                onFilterChange={setFilter}
                onClearFilters={handleClearFilters}
                onSelectRun={handleSelectRun}
              />
              <EngineeringRunDetail
                selectedRun={selectedRun}
                attribution={pipeline.data.orchestration.current_publication.attribution}
                orchestrationObservedAt={pipeline.data.orchestration.observed_at}
                headingRef={detailHeading}
                emptyInspectorRef={emptyInspectorRef}
                onClearSelection={handleCloseRun}
                onClearFilters={handleClearFilters}
                onRetry={handlePipelineRetry}
                onInspect={(itemId) => inspect(itemId, true)}
              />
            </div>

            <EngineeringDbtEvidence
              dbtEvidence={pipeline.data.dbt_evidence}
              mode={mode}
              onInspect={(itemId) => inspect(itemId, true)}
            />
          </>
        )}
      </div>
    </div>
  )
}

/**
 * The Data Engineering Studio workspace: read-only pipeline run history, chronological stage attempts,
 * supervision and recovery states, exact publication attribution, and independent historical dbt evidence.
 * `api` is absent when not wired; the workspace then reports unconnected state and sends nothing.
 */
export function Engineering({ api, mode }: { api?: OperationsApi; mode: 'mock' | 'real' }) {
  if (!api) {
    return (
      <StateMessage
        kind="unavailable"
        title="Data Engineering Studio is not connected"
        message="No Operations client is configured, so nothing is requested."
      />
    )
  }
  return <EngineeringWorkspace api={api} mode={mode} />
}
