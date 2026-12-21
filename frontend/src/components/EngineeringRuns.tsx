import type { RefObject } from 'react'
import {
  OPERATIONS_RESPONSE_MAX_RUNS,
  OPERATIONS_RUN_STATES,
  OPERATIONS_SOURCES,
  type OperationsOrchestrationDetail,
  type OperationsRun,
  type OperationsRunState,
  type OperationsSource,
} from '../api/operations-types'
import { formatInt } from '../lib/format'
import {
  LEDGER_STATE_LABELS,
  OUTCOME_LABELS,
  RUN_STATE_LABELS,
  describeLedgerUnavailability,
  formatDatasetSource,
  formatSecondsDuration,
  summarizeRunAttempts,
} from '../lib/operationsLabels'
import { engineeringHash, type EngineeringScope, type OperationsRunsFilter } from '../state/useOperations'
import { RunStateMark } from './EngineeringSummary'
import { Panel, StateMessage } from './ui'

const field = 'surface h-9 w-full min-w-0 rounded-[10px] px-2.5 text-[13px] text-ink'
const fieldLabel = 'text-[12px] font-medium text-ink3'

export interface EngineeringRunsProps {
  scope: EngineeringScope
  orchestration: OperationsOrchestrationDetail
  filteredRuns: OperationsRun[]
  stateFilterRef?: RefObject<HTMLSelectElement | null>
  onFilterChange: (patch: Partial<OperationsRunsFilter>) => void
  onClearFilters: () => void
  onSelectRun: (runId: number) => void
}

export function EngineeringRuns({
  scope,
  orchestration,
  filteredRuns,
  stateFilterRef,
  onFilterChange,
  onClearFilters,
  onSelectRun,
}: EngineeringRunsProps) {
  const hasFilters = Boolean(scope.state || scope.source)
  const returnedCount = orchestration.runs.length
  const windowRuns = orchestration.window?.runs ?? 0
  const truncated = orchestration.window?.truncated ?? false

  const countMessage =
    orchestration.evidence === 'unavailable'
      ? `Pipeline ledger is ${LEDGER_STATE_LABELS[orchestration.state].toLowerCase()}; no runs are available.`
      : orchestration.state === 'empty'
        ? '0 runs recorded in the pipeline ledger.'
        : hasFilters
          ? `Showing ${formatInt(filteredRuns.length)} matching of ${formatInt(returnedCount)} returned ${returnedCount === 1 ? 'run' : 'runs'} (${formatInt(windowRuns)} in ${truncated ? 'truncated ' : ''}recent window).`
          : windowRuns > returnedCount
            ? `Showing newest ${formatInt(returnedCount)} of ${formatInt(windowRuns)} runs in ${truncated ? 'truncated ' : ''}recent window (response cap ${OPERATIONS_RESPONSE_MAX_RUNS}).`
            : `Showing ${formatInt(returnedCount)} of ${formatInt(windowRuns)} ${windowRuns === 1 ? 'run' : 'runs'} in recent window.`

  return (
    <Panel
      title="Pipeline runs"
      description="Bounded history ordered newest first. Recent-window totals cover up to 50 runs, while state and source filters narrow only the newest 10 returned runs."
      actions={
        hasFilters ? (
          <button
            type="button"
            onClick={onClearFilters}
            className="rounded-[9px] border border-line bg-panel px-2.5 py-1 text-[12.5px] font-medium text-accent transition hover:bg-hover"
          >
            Clear filters
          </button>
        ) : undefined
      }
    >
      <div className="grid gap-3">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="grid min-w-0 gap-1">
            <label htmlFor="engineering-state" className={fieldLabel}>
              State
            </label>
            <select
              ref={stateFilterRef}
              id="engineering-state"
              value={scope.state ?? ''}
              onChange={(e) =>
                onFilterChange({ state: (e.target.value || undefined) as OperationsRunState | undefined })
              }
              className={field}
            >
              <option value="">All states</option>
              {OPERATIONS_RUN_STATES.map((s) => (
                <option key={s} value={s}>
                  {RUN_STATE_LABELS[s]}
                </option>
              ))}
            </select>
          </div>

          <div className="grid min-w-0 gap-1">
            <label htmlFor="engineering-source" className={fieldLabel}>
              Source
            </label>
            <select
              id="engineering-source"
              value={scope.source ?? ''}
              onChange={(e) =>
                onFilterChange({ source: (e.target.value || undefined) as OperationsSource | undefined })
              }
              className={field}
            >
              <option value="">All sources</option>
              {OPERATIONS_SOURCES.map((s) => (
                <option key={s} value={s}>
                  {formatDatasetSource(s)}
                </option>
              ))}
            </select>
          </div>
        </div>

        <p aria-live="polite" className="num m-0 text-[12.5px] text-ink3">
          {countMessage}
        </p>
      </div>

      <div className="mt-4">
        {orchestration.evidence === 'unavailable' && (
          <StateMessage
            compact
            kind="unavailable"
            title={`Run history unavailable (${LEDGER_STATE_LABELS[orchestration.state]})`}
            message={describeLedgerUnavailability(orchestration.state, orchestration.reason)}
          />
        )}

        {orchestration.evidence === 'observed' && orchestration.state === 'empty' && (
          <StateMessage
            compact
            kind="empty"
            title="No pipeline runs recorded"
            message="The pipeline orchestration ledger is installed and readable, with 0 runs recorded."
          />
        )}

        {orchestration.evidence === 'observed' && orchestration.state === 'observed' && filteredRuns.length === 0 && (
          <div className="grid gap-2">
            <StateMessage
              compact
              kind="empty"
              title="No returned runs match these filters"
              message={`None of the newest ${formatInt(returnedCount)} returned runs match the active state or source filter.`}
            />
            {hasFilters && (
              <div className="text-center">
                <button
                  type="button"
                  onClick={onClearFilters}
                  className="rounded-[10px] px-3 py-1.5 text-[13px] font-medium text-accent hover:bg-hover"
                >
                  Clear filters
                </button>
              </div>
            )}
          </div>
        )}

        {orchestration.evidence === 'observed' && filteredRuns.length > 0 && (
          <ul
            id="engineering-runs"
            aria-label="Pipeline runs"
            className="m-0 grid max-h-[36rem] list-none gap-1.5 overflow-y-auto p-0 pr-0.5"
          >
            {filteredRuns.map((run) => {
              const selected = run.run_id === scope.run
              const attemptSummary = summarizeRunAttempts(run.attempts)
              const timingText =
                run.state === 'running'
                  ? `Elapsed ${formatSecondsDuration(run.elapsed_seconds, 'Unavailable')}`
                  : formatSecondsDuration(run.duration_seconds, 'Duration unavailable')

              return (
                <li key={run.run_id}>
                  <a
                    data-run-id={run.run_id}
                    href={engineeringHash({ ...scope, run: run.run_id })}
                    aria-current={selected ? 'true' : undefined}
                    onClick={(e) => {
                      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
                      e.preventDefault()
                      onSelectRun(run.run_id)
                    }}
                    className={`block min-w-0 rounded-[10px] border px-3 py-2.5 transition-colors ${
                      selected
                        ? 'border-accent bg-accentsoft/50 text-ink'
                        : 'border-transparent bg-panel text-ink2 hover:border-line hover:bg-hover hover:text-ink'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                      <span className="num text-[13.5px] font-medium text-ink">
                        Run #{formatInt(run.run_id)}
                      </span>
                      <RunStateMark state={run.state} compact />
                    </div>

                    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-ink2">
                      <span>{formatDatasetSource(run.source)}</span>
                      {run.outcome && (
                        <>
                          <span aria-hidden className="text-ink3">·</span>
                          <span className="font-medium text-ink">{OUTCOME_LABELS[run.outcome]}</span>
                        </>
                      )}
                      {run.error_class && (
                        <>
                          <span aria-hidden className="text-ink3">·</span>
                          <span className="font-mono text-[11.5px] text-danger">{run.error_class}</span>
                        </>
                      )}
                    </div>

                    {(run.publication?.is_current === true ||
                      run.awaiting_recovery === true ||
                      (run.state === 'running' && run.supervision === 'unknown') ||
                      run.recovered ||
                      run.cancel_requested_at !== null) && (
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11.5px]">
                        {run.publication?.is_current === true && (
                          <span className="rounded-[6px] border border-accent/40 bg-accentsoft/60 px-1.5 py-0.5 font-medium text-accent">
                            Current publication
                          </span>
                        )}
                        {run.awaiting_recovery === true && (
                          <span className="rounded-[6px] border border-caution/50 bg-cautionsoft/60 px-1.5 py-0.5 font-medium text-caution">
                            Awaiting recovery
                          </span>
                        )}
                        {run.state === 'running' && run.supervision === 'unknown' && (
                          <span className="rounded-[6px] border border-line bg-panel2 px-1.5 py-0.5 text-ink2">
                            Supervision unknown
                          </span>
                        )}
                        {run.recovered && (
                          <span className="rounded-[6px] border border-line bg-panel2 px-1.5 py-0.5 font-medium text-ink2">
                            Recovered
                          </span>
                        )}
                        {run.cancel_requested_at !== null && (
                          <span className="rounded-[6px] border border-caution/40 bg-cautionsoft/40 px-1.5 py-0.5 text-caution">
                            Cancel requested
                          </span>
                        )}
                      </div>
                    )}

                    <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11.5px] text-ink3">
                      <span className="num font-mono">{run.started_at}</span>
                      <span aria-hidden>·</span>
                      <span className="num">{timingText}</span>
                      <span aria-hidden>·</span>
                      <span className="num">
                        {formatInt(attemptSummary.total)} {attemptSummary.total === 1 ? 'attempt' : 'attempts'}
                        {attemptSummary.hasRetries
                          ? ` (${formatInt(attemptSummary.retries)} ${attemptSummary.retries === 1 ? 'retry' : 'retries'})`
                          : ''}
                      </span>
                    </div>
                  </a>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </Panel>
  )
}
