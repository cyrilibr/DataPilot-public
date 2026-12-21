import type { ReactNode } from 'react'
import type {
  OperationsActiveRun,
  OperationsEvidenceLegend,
  OperationsLedgerReason,
  OperationsLedgerState,
} from '../api/operations-types'
import { activeRunSupervisionEpistemicState } from '../api/operations-validate'
import { formatInt } from '../lib/format'
import {
  LEDGER_REASON_LABELS,
  LEDGER_STATE_LABELS,
  SUPERVISION_LABELS,
  describeLedgerUnavailability,
  formatAwaitingRecovery,
  formatDatasetSource,
  formatDurationWithExact,
} from '../lib/operationsLabels'
import { EpistemicChip, RunStateMark } from './OperationsMarks'
import { StateMessage } from './ui'

export interface ObservationTimestampsPanelProps {
  items: readonly { label: string; value: string }[]
  legend: OperationsEvidenceLegend
}

/** Displays independent cache observation timestamps and the verbatim evidence legend. */
export function ObservationTimestampsPanel({ items, legend }: ObservationTimestampsPanelProps) {
  return (
    <section aria-label="Observation timestamps" className="surface min-w-0 rounded-[14px] px-4 py-3.5 md:px-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-[13.5px] font-medium text-ink">Independent observation timestamps</h2>
        <span className="text-[12px] text-ink3">
          Separate backend caches refresh independently; never read as a single atomic snapshot.
        </span>
      </div>
      <dl className="m-0 mt-3 grid grid-cols-[repeat(auto-fit,minmax(min(100%,14.5rem),1fr))] gap-2.5">
        {items.map((item) => (
          <div key={item.label} className="rounded-[10px] border border-line bg-panel2 px-3 py-2">
            <dt className="text-[11.5px] text-ink3">{item.label}</dt>
            <dd className="num m-0 mt-0.5 break-all font-mono text-[12px] text-ink">{item.value}</dd>
          </div>
        ))}
      </dl>
      <details className="mt-3 border-t border-line pt-2.5 text-[12.5px] text-ink2">
        <summary className="cursor-pointer font-medium text-ink3 hover:text-ink">Evidence legend</summary>
        <dl className="m-0 mt-2 grid gap-x-6 gap-y-1.5 sm:grid-cols-[auto_minmax(0,1fr)]">
          <div className="contents">
            <dt className="font-medium text-ink">Observed</dt>
            <dd className="m-0 text-ink3">{legend.observed}</dd>
          </div>
          <div className="contents">
            <dt className="font-medium text-ink">Historical</dt>
            <dd className="m-0 text-ink3">{legend.historical}</dd>
          </div>
          <div className="contents">
            <dt className="font-medium text-ink">Unavailable</dt>
            <dd className="m-0 text-ink3">{legend.unavailable}</dd>
          </div>
        </dl>
      </details>
    </section>
  )
}

export interface ActiveRunSupervisionCardProps {
  activeRun: OperationsActiveRun
  action: ReactNode
  headingLevel?: 2 | 3
  asSection?: boolean
}

/**
 * Shared active-run supervision presentation. Preserves exact `Running` state (never relabelled
 * `interrupted`) and describes supervision lock state only at the orchestration observation instant.
 */
export function ActiveRunSupervisionCard({
  activeRun,
  action,
  headingLevel = 3,
  asSection = false,
}: ActiveRunSupervisionCardProps) {
  const Heading = headingLevel === 2 ? 'h2' : 'h3'
  const summary =
    activeRun.awaiting_recovery === true
      ? 'Supervisor lock was not held past the 30 s grace window. The ledger still records this run as Running (never relabelled interrupted) until recovery finalizes it.'
      : activeRun.supervision === 'held'
        ? 'Supervisor lock was held at the orchestration observation instant (no ongoing liveness is inferred beyond that observation).'
        : 'Supervision or recovery status was inconclusive at the orchestration observation instant.'

  const body = (
    <>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <Heading
              className={`m-0 font-medium text-ink ${headingLevel === 2 ? 'text-[15px]' : 'text-[14px]'}`}
            >
              Active run · <span className="num">Run #{formatInt(activeRun.run_id)}</span>
            </Heading>
            <RunStateMark state={activeRun.state} compact />
            <EpistemicChip state={activeRunSupervisionEpistemicState(activeRun)} />
          </div>
          <p className="m-0 mt-1 text-[12.5px] leading-relaxed text-ink2">{summary}</p>
        </div>
        {action}
      </div>
      <dl className="m-0 mt-3 grid grid-cols-1 gap-x-6 gap-y-2 border-t border-line pt-3 text-[12.5px] sm:grid-cols-2 lg:grid-cols-4">
        <div>
          <dt className="text-ink3">Source</dt>
          <dd className="m-0 mt-0.5 text-ink">{formatDatasetSource(activeRun.source)}</dd>
        </div>
        <div>
          <dt className="text-ink3">Supervision</dt>
          <dd className="m-0 mt-0.5 font-medium text-ink">{SUPERVISION_LABELS[activeRun.supervision]}</dd>
        </div>
        <div>
          <dt className="text-ink3">Recovery status</dt>
          <dd className={`m-0 mt-0.5 ${activeRun.awaiting_recovery === true ? 'font-medium text-caution' : 'text-ink'}`}>
            {formatAwaitingRecovery(activeRun.state, activeRun.supervision, activeRun.awaiting_recovery)}
          </dd>
        </div>
        <div>
          <dt className="text-ink3">Elapsed time</dt>
          <dd className="num m-0 mt-0.5 text-ink">
            {formatDurationWithExact(activeRun.elapsed_seconds, 'Unavailable')}
          </dd>
        </div>
        <div>
          <dt className="text-ink3">Started at</dt>
          <dd className="num m-0 mt-0.5 break-all font-mono text-[12px] text-ink2">{activeRun.started_at}</dd>
        </div>
        {activeRun.cancel_requested_at !== null && (
          <div>
            <dt className="text-ink3">Cancel requested at</dt>
            <dd className="num m-0 mt-0.5 break-all font-mono text-[12px] text-caution">
              {activeRun.cancel_requested_at}
            </dd>
          </div>
        )}
      </dl>
    </>
  )

  if (asSection) {
    return (
      <section
        aria-label="Active run supervision"
        className={`surface min-w-0 rounded-[14px] p-4 md:px-6 md:py-4 ${
          activeRun.awaiting_recovery === true ? 'border-caution' : ''
        }`}
      >
        {body}
      </section>
    )
  }

  return (
    <div
      className={`rounded-[12px] border p-4 ${
        activeRun.awaiting_recovery === true ? 'border-caution bg-cautionsoft/30' : 'border-line bg-panel2'
      }`}
    >
      {body}
    </div>
  )
}

export interface LedgerUnavailableViewProps {
  state: OperationsLedgerState
  reason: OperationsLedgerReason | null
  observedAt: string
}

/** Shared unavailable/uninstalled/incompatible pipeline ledger presentation. */
export function LedgerUnavailableView({ state, reason, observedAt }: LedgerUnavailableViewProps) {
  return (
    <div className="grid gap-3">
      <StateMessage
        compact
        kind="unavailable"
        title={`Pipeline ledger ${LEDGER_STATE_LABELS[state].toLowerCase()}`}
        message={describeLedgerUnavailability(state, reason)}
      />
      <dl className="m-0 grid gap-x-6 gap-y-1.5 border-t border-line pt-3 text-[13px] sm:grid-cols-[minmax(0,11.5rem)_minmax(0,1fr)]">
        <dt className="text-ink3">Ledger state</dt>
        <dd className="m-0 min-w-0 text-ink">
          {LEDGER_STATE_LABELS[state]} <span className="font-mono text-[12px] text-ink3">({state})</span>
        </dd>
        {reason !== null && (
          <>
            <dt className="text-ink3">Reason</dt>
            <dd className="m-0 min-w-0 text-caution">
              {LEDGER_REASON_LABELS[reason]} <span className="font-mono text-[12px]">({reason})</span>
            </dd>
          </>
        )}
        <dt className="text-ink3">Orchestration observed at</dt>
        <dd className="num m-0 min-w-0 break-all font-mono text-[12.5px] text-ink2">{observedAt}</dd>
      </dl>
    </div>
  )
}
