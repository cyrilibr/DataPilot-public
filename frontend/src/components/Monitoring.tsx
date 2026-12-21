import { useCallback, useMemo, useRef } from 'react'
import type { OperationsApi } from '../api/operations-types'
import { monitoringEvidence } from '../lib/operationsEvidence'
import { useEvidence, useEvidenceSource } from '../state/evidence'
import { useOperations } from '../state/useOperations'
import { MonitoringOverview } from './MonitoringOverview'
import { MonitoringSections } from './MonitoringSections'
import { Chip, Skeleton, StateMessage, errorState } from './ui'

function MonitoringWorkspace({ api, mode }: { api: OperationsApi; mode: 'mock' | 'real' }) {
  const { health, healthDisabled, reloadHealth } = useOperations(api, { health: true, pipeline: false })
  const { inspect } = useEvidence()
  const refreshBtnRef = useRef<HTMLButtonElement>(null)
  const fixture = mode === 'mock'

  const handleRetry = useCallback(() => {
    refreshBtnRef.current?.focus({ preventScroll: true })
    reloadHealth()
  }, [reloadHealth])

  const evidenceSource = useMemo(
    () =>
      monitoringEvidence({
        health: { data: health.data, error: health.error, loading: health.loading },
        provenance: fixture ? 'mock' : 'api',
      }),
    [health.data, health.error, health.loading, fixture],
  )
  useEvidenceSource(evidenceSource)

  const healthErrorView = health.error
    ? healthDisabled
      ? {
          kind: 'unavailable' as const,
          message:
            'The server returned 404 NOT_FOUND for /api/v1/operations/health. Operations routes may be disabled, request headers may have been refused, or the route may not exist on this server. No operational metrics are fabricated.',
        }
      : health.error.code === 'VALIDATION_ERROR' ||
          health.error.code === 'METHOD_NOT_ALLOWED' ||
          health.error.code === 'BAD_RESPONSE'
        ? { kind: 'error' as const, message: health.error.message }
        : errorState(health.error)
    : undefined

  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <h1 className="m-0 text-[26px] font-medium leading-[1.15] tracking-[-0.035em] md:text-[30px]">
            System Monitoring
          </h1>
          <p className="m-0 mt-1 max-w-[82ch] text-[13px] text-ink2">
            Read-only operational readiness, subsystem availability, quality status, and bounded pipeline orchestration summary.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {fixture && <Chip tone="accent" dashed>Fixture data: synthetic operations evidence</Chip>}
          {health.data && (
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
            onClick={reloadHealth}
            className="rounded-[10px] border border-line bg-panel px-3 py-1.5 text-[13px] font-medium text-ink transition hover:bg-hover"
          >
            {health.loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>

      <div className="mt-5 grid gap-4">
        {health.loading && !health.data && (
          <div role="status" aria-busy="true" aria-label="Loading system monitoring" className="grid gap-4">
            <div className="surface rounded-[14px] p-5">
              <Skeleton className="h-5 w-52 max-w-full" />
              <Skeleton className="mt-3 h-16 w-full" />
            </div>
            <div className="grid gap-4 xl:grid-cols-2">
              <div className="surface rounded-[14px] p-5">
                <Skeleton className="h-5 w-40 max-w-full" />
                <Skeleton className="mt-3 h-28 w-full" />
              </div>
              <div className="surface rounded-[14px] p-5">
                <Skeleton className="h-5 w-44 max-w-full" />
                <Skeleton className="mt-3 h-28 w-full" />
              </div>
            </div>
            <div className="surface rounded-[14px] p-5">
              <Skeleton className="h-5 w-44 max-w-full" />
              <Skeleton className="mt-3 h-36 w-full" />
            </div>
          </div>
        )}

        {!health.loading && healthErrorView && health.error && (
          <section aria-label="System monitoring status" className="surface min-w-0 rounded-[14px] p-5">
            <StateMessage
              {...healthErrorView}
              title={
                healthDisabled
                  ? 'Operations routes are disabled or unavailable'
                  : 'Operational health could not be loaded'
              }
              requestId={health.error.requestId}
              onRetry={handleRetry}
              compact
            />
          </section>
        )}

        {!health.loading && health.data && (
          <>
            <MonitoringOverview health={health.data} mode={mode} onInspect={(itemId) => inspect(itemId, true)} />
            <MonitoringSections health={health.data} onInspect={(itemId) => inspect(itemId, true)} />
          </>
        )}
      </div>
    </div>
  )
}

/**
 * The System Monitoring workspace: read-only readiness, subsystem health across all six contract-supported
 * subsystems, quality status summary, and bounded pipeline orchestration monitoring.
 * `api` is absent when not wired; the workspace then reports unconnected state and sends nothing.
 */
export function Monitoring({ api, mode }: { api?: OperationsApi; mode: 'mock' | 'real' }) {
  if (!api) {
    return (
      <StateMessage
        kind="unavailable"
        title="System Monitoring is not connected"
        message="No Operations client is configured, so nothing is requested."
      />
    )
  }
  return <MonitoringWorkspace api={api} mode={mode} />
}
