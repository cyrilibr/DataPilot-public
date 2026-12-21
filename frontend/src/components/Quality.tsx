import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { QualityApi, QualityDimension, QualityStatus } from '../api/quality-types'
import { qualityEvidence } from '../lib/qualityEvidence'
import { useEvidence, useEvidenceSource, useMedia } from '../state/evidence'
import { useQuality, type QualityTab } from '../state/useQuality'
import { QualityCheckDetail } from './QualityCheckDetail'
import { QualityChecks } from './QualityChecks'
import { QualityEvidence } from './QualityEvidence'
import { QualitySummary, SnapshotConsistencyBanner } from './QualitySummary'
import { Chip, Segmented, Skeleton, StateMessage, errorState, restoreFocus } from './ui'

const NARROW = '(min-width: 80rem)'
const TAB_OPTIONS: { value: QualityTab; label: string }[] = [
  { value: 'checks', label: 'Checks' },
  { value: 'evidence', label: 'Models & Reconciliation' },
]

function QualityWorkspace({ api, mode }: { api: QualityApi; mode: 'mock' | 'real' }) {
  const state = useQuality(api)
  const { scope, filter, summary, checks, detail, evidence, snapshot, setTab, setFilter, selectCheck, reloadAll } = state
  const { inspect, open: evidenceOpen, wide: evidenceWide } = useEvidence()
  const dockedEvidence = evidenceOpen && evidenceWide
  const wide = useMedia(NARROW)
  const focusDetailTarget = useRef<string | undefined>(undefined)
  const pendingCloseFocus = useRef<string | null>(null)
  const detailHeading = useRef<HTMLHeadingElement>(null)
  const emptyInspectorRef = useRef<HTMLElement>(null)
  const fixture = mode === 'mock'

  const evidenceSource = useMemo(
    () =>
      qualityEvidence({
        scope,
        filter,
        summary: { data: summary.data, error: summary.error, loading: summary.loading },
        checks: { data: checks.data, error: checks.error, loading: checks.loading },
        detail: { data: detail.data, error: detail.error, loading: detail.loading },
        evidence: { data: evidence.data, error: evidence.error, loading: evidence.loading },
        snapshot,
        provenance: fixture ? 'mock' : 'api',
      }),
    [
      scope,
      filter,
      summary.data,
      summary.error,
      summary.loading,
      checks.data,
      checks.error,
      checks.loading,
      detail.data,
      detail.error,
      detail.loading,
      evidence.data,
      evidence.error,
      evidence.loading,
      snapshot,
      fixture,
    ],
  )
  useEvidenceSource(evidenceSource)

  const loadedDetailId = detail.data?.definition.id
  useEffect(() => {
    const target = focusDetailTarget.current
    if (!target) return
    if (scope.tab !== 'checks' || !scope.check || wide || detail.error || scope.check !== target) {
      focusDetailTarget.current = undefined
      return
    }
    if (loadedDetailId === target) {
      focusDetailTarget.current = undefined
      detailHeading.current?.focus({ preventScroll: true })
      detailHeading.current?.scrollIntoView?.({ block: 'start' })
    }
  }, [scope.tab, scope.check, loadedDetailId, detail.error, wide])

  const handleSelectCheck = useCallback(
    (checkId: string) => {
      if (!wide && loadedDetailId === checkId) {
        focusDetailTarget.current = undefined
        detailHeading.current?.focus({ preventScroll: true })
        detailHeading.current?.scrollIntoView?.({ block: 'start' })
      } else {
        focusDetailTarget.current = wide ? undefined : checkId
      }
      selectCheck(checkId)
      inspect(`check:${checkId}`, false)
    },
    [wide, loadedDetailId, selectCheck, inspect],
  )

  // Explicit Close only: the opener link when it is still listed, else the empty inspector. History navigation never sets the intent.
  useEffect(() => {
    const closedId = pendingCloseFocus.current
    if (closedId === null || scope.check !== undefined) return
    pendingCloseFocus.current = null
    const link = Array.from(document.querySelectorAll<HTMLElement>('#quality-checks a[data-check-id]')).find((a) => a.dataset.checkId === closedId)
    restoreFocus(link ?? emptyInspectorRef.current)
  }, [scope.check])

  const handleCloseCheck = useCallback(() => {
    pendingCloseFocus.current = scope.check ?? null
    selectCheck(undefined)
  }, [scope.check, selectCheck])

  const handleToggleDimension = useCallback(
    (dimension: QualityDimension) => {
      const next = scope.dimension === dimension ? undefined : dimension
      setFilter({ dimension: next })
      if (scope.tab !== 'checks') setTab('checks')
    },
    [scope.dimension, scope.tab, setFilter, setTab],
  )

  const handleToggleStatus = useCallback(
    (status: QualityStatus) => {
      const next = scope.status === status ? undefined : status
      setFilter({ status: next })
      if (scope.tab !== 'checks') setTab('checks')
    },
    [scope.status, scope.tab, setFilter, setTab],
  )

  const handleFilterObject = useCallback(
    (objectId: string) => {
      setFilter({ object_id: objectId })
      if (scope.tab !== 'checks') setTab('checks')
    },
    [scope.tab, setFilter, setTab],
  )

  const summaryErrorView = summary.error
    ? summary.error.code === 'VALIDATION_ERROR'
      ? { kind: 'error' as const, message: summary.error.message }
      : errorState(summary.error)
    : undefined

  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <h1 className="m-0 text-[26px] font-medium leading-[1.15] tracking-[-0.035em] md:text-[30px]">
            Data Quality Center
          </h1>
          <p className="m-0 mt-1 max-w-[80ch] text-[13px] text-ink2">
            Declared checks, live runtime observations, and publication-scoped execution evidence.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {fixture && <Chip tone="accent" dashed>Fixture data: synthetic execution evidence</Chip>}
          <button
            type="button"
            onClick={reloadAll}
            className="rounded-[10px] border border-line bg-panel px-3 py-1.5 text-[13px] font-medium text-ink transition hover:bg-hover"
          >
            Reload all
          </button>
        </div>
      </div>

      <div className="mt-5 grid gap-4">
        <SnapshotConsistencyBanner snapshot={snapshot} onReloadAll={reloadAll} />

        {summary.loading && (
          <div role="status" aria-busy="true" aria-label="Loading quality summary" className="grid gap-4">
            <div className="surface rounded-[14px] p-5">
              <Skeleton className="h-5 w-48 max-w-full" />
              <Skeleton className="mt-3 h-20 w-full" />
            </div>
            <div className="surface rounded-[14px] p-5">
              <Skeleton className="h-5 w-40 max-w-full" />
              <Skeleton className="mt-3 h-32 w-full" />
            </div>
          </div>
        )}

        {!summary.loading && summaryErrorView && summary.error && (
          <section aria-label="Quality summary" className="surface min-w-0 rounded-[14px] p-5">
            <StateMessage
              {...summaryErrorView}
              title="Quality summary could not be loaded"
              requestId={summary.error.requestId}
              onRetry={summary.reload}
              compact
            />
          </section>
        )}

        {!summary.loading && summary.data && (
          <QualitySummary
            summary={summary.data}
            mode={mode}
            activeDimension={scope.dimension}
            activeStatus={scope.status}
            onToggleDimension={handleToggleDimension}
            onToggleStatus={handleToggleStatus}
            onInspectScope={() => inspect('scope', true)}
          />
        )}
      </div>

      <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
        <Segmented label="Quality view" value={scope.tab} options={TAB_OPTIONS} onChange={setTab} />
        <p className="m-0 text-[12.5px] text-ink3">
          {scope.tab === 'checks'
            ? 'Browse checks and inspect individual definitions and outcomes.'
            : 'Inspect retained dbt model executions and source-to-Silver reconciliation.'}
        </p>
      </div>

      <div className="mt-4">
        {scope.tab === 'checks' ? (
          <div
            className={`grid items-start gap-4 ${
              dockedEvidence ? '2xl:grid-cols-[minmax(0,23rem)_minmax(0,1fr)]' : 'xl:grid-cols-[minmax(0,24rem)_minmax(0,1fr)]'
            }`}
          >
            <QualityChecks
              scope={scope}
              data={checks.data}
              loading={checks.loading}
              error={checks.error}
              onRetry={checks.reload}
              onFilterChange={setFilter}
              onClearFilters={state.clearFilters}
              onPageChange={state.setPage}
              onPageSizeChange={state.setPageSize}
              onSelectCheck={handleSelectCheck}
            />
            <QualityCheckDetail
              selectedCheckId={scope.check}
              data={detail.data}
              loading={detail.loading}
              error={detail.error}
              snapshotDisagreement={snapshot.disagreementFor.detail}
              headingRef={detailHeading}
              emptyInspectorRef={emptyInspectorRef}
              onRetry={detail.reload}
              onReloadAll={reloadAll}
              onClearSelection={handleCloseCheck}
              onFilterObject={handleFilterObject}
              onInspectCheck={(id) => inspect(`check:${id}`, true)}
            />
          </div>
        ) : (
          <QualityEvidence
            data={evidence.data}
            loading={evidence.loading}
            error={evidence.error}
            mode={mode}
            snapshotDisagreement={snapshot.disagreementFor.evidence}
            onRetry={evidence.reload}
            onReloadAll={reloadAll}
            onInspect={(itemId) => inspect(itemId, true)}
          />
        )}
      </div>
    </div>
  )
}

/**
 * The Data Quality Center: publication evidence availability, check inventory and detail inspector,
 * and retained model execution / source reconciliation evidence. `api` is absent when not wired.
 */
export function Quality({ api, mode }: { api?: QualityApi; mode: 'mock' | 'real' }) {
  if (!api) {
    return (
      <StateMessage
        kind="unavailable"
        title="Data Quality Center is not connected"
        message="No Quality client is configured, so nothing is requested."
      />
    )
  }
  return <QualityWorkspace api={api} mode={mode} />
}
