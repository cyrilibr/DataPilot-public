import type { ReactNode, RefObject } from 'react'
import {
  OPERATIONS_INGEST_MAX_ATTEMPTS,
  OPERATIONS_PUBLISH_MAX_ATTEMPTS,
  type OperationsAttribution,
} from '../api/operations-types'
import { activeRunSupervisionEpistemicState } from '../api/operations-validate'
import { formatInt } from '../lib/format'
import {
  ATTEMPT_RESULT_LABELS,
  OUTCOME_LABELS,
  STAGE_LABELS,
  SUPERVISION_LABELS,
  formatAwaitingRecovery,
  formatDatasetSource,
  formatDurationWithExact,
  formatErrorClass,
  formatIsCurrent,
  sortAttemptsChronologically,
  summarizeRunAttempts,
} from '../lib/operationsLabels'
import type { SelectedRunResolution } from '../state/useOperations'
import { AttemptStateMark, EpistemicChip, RunStateMark } from './EngineeringSummary'
import { Chip, Panel, Skeleton, StateMessage } from './ui'

const mono = 'font-mono text-[12.5px] break-all'
const th = 'px-3 py-2 text-left text-[12px] font-medium text-ink3 whitespace-nowrap'
const thNum = 'px-3 py-2 text-right text-[12px] font-medium text-ink3 whitespace-nowrap'
const td = 'px-3 py-2 align-top text-[13px] text-ink2'
const tdNum = 'num px-3 py-2 align-top text-right text-[13px] text-ink whitespace-nowrap'

function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="m-0 grid gap-x-6 gap-y-2.5 md:grid-cols-[minmax(0,11rem)_minmax(0,1fr)]">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-[12.5px] text-ink3">{k}</dt>
          <dd className="m-0 min-w-0 break-words text-[13px] text-ink">{v}</dd>
        </div>
      ))}
    </dl>
  )
}

export interface EngineeringRunDetailProps {
  selectedRun: SelectedRunResolution
  attribution: OperationsAttribution
  orchestrationObservedAt: string
  headingRef: RefObject<HTMLHeadingElement | null>
  emptyInspectorRef?: RefObject<HTMLElement | null>
  onClearSelection: () => void
  onClearFilters: () => void
  onRetry?: () => void
  onInspect: (itemId: string) => void
}

export function EngineeringRunDetail({
  selectedRun,
  attribution,
  orchestrationObservedAt,
  headingRef,
  emptyInspectorRef,
  onClearSelection,
  onClearFilters,
  onRetry,
  onInspect,
}: EngineeringRunDetailProps) {
  if (selectedRun.status === 'none') {
    return (
      <section
        ref={emptyInspectorRef}
        tabIndex={-1}
        aria-label="Run inspector"
        className="surface min-w-0 rounded-[14px] p-5 outline-none focus-visible:outline-2 focus-visible:outline-accent"
      >
        <StateMessage
          compact
          kind="empty"
          title="Select a pipeline run"
          message="Execution metadata, supervision and recovery state, publication attribution, and chronological stage attempts appear here."
        />
      </section>
    )
  }

  if (selectedRun.status === 'loading') {
    return (
      <div
        role="status"
        aria-busy="true"
        aria-label={`Loading Run #${selectedRun.runId}`}
        className="surface min-w-0 rounded-[14px] p-5"
      >
        <Skeleton className="h-6 w-48 max-w-full" />
        <Skeleton className="mt-2 h-4 w-72 max-w-full" />
        <Skeleton className="mt-5 h-40 w-full" />
      </div>
    )
  }

  if (selectedRun.status === 'unavailable') {
    const title =
      selectedRun.reason === 'outside_response_limit'
        ? `Run #${formatInt(selectedRun.runId)} is outside the returned runs`
        : selectedRun.reason === 'ledger_unavailable'
          ? `Run #${formatInt(selectedRun.runId)} is unavailable`
          : selectedRun.reason === 'ledger_empty'
            ? `Run #${formatInt(selectedRun.runId)} is not in an empty ledger`
            : selectedRun.reason === 'pipeline_error'
              ? `Run #${formatInt(selectedRun.runId)} could not be loaded`
              : `Run #${formatInt(selectedRun.runId)} was not found`

    const extraNote =
      selectedRun.reason === 'outside_response_limit'
        ? ' This does not mean the run does not exist in history — only the newest 10 runs are returned by the endpoint.'
        : ''

    return (
      <section aria-label="Run inspector" className="surface min-w-0 rounded-[14px] p-5">
        <StateMessage
          compact
          kind={selectedRun.reason === 'pipeline_error' || selectedRun.reason === 'ledger_unavailable' ? 'unavailable' : 'empty'}
          title={title}
          message={`${selectedRun.message}${extraNote}`}
          onRetry={selectedRun.reason === 'pipeline_error' ? onRetry : undefined}
        />
        <div className="text-center">
          <button
            type="button"
            onClick={onClearSelection}
            className="rounded-[10px] px-3 py-1.5 text-[13px] font-medium text-accent hover:bg-hover"
          >
            Clear selection
          </button>
        </div>
      </section>
    )
  }

  const { run, hiddenByFilter } = selectedRun
  const orderedAttempts = sortAttemptsChronologically(run.attempts)
  const attemptSummary = summarizeRunAttempts(orderedAttempts)
  const isRunning = run.state === 'running'
  const supervisionEpistemic = isRunning
    ? activeRunSupervisionEpistemicState({
        supervision: run.supervision as 'held' | 'not_held' | 'unknown',
        awaiting_recovery: run.awaiting_recovery,
      })
    : undefined

  return (
    <div className="grid min-w-0 gap-4">
      <section aria-label="Run inspector" className="surface min-w-0 rounded-[14px] p-4 md:px-6 md:py-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h2
              ref={headingRef}
              tabIndex={-1}
              className="num m-0 text-[19px] font-medium leading-snug tracking-[-0.025em] text-ink outline-none"
            >
              Run #{formatInt(run.run_id)}
            </h2>
            <p className="m-0 mt-1 text-[13px] text-ink3">
              {formatDatasetSource(run.source)} · Started <span className="num font-mono">{run.started_at}</span>
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => onInspect(`run:${run.run_id}`)}
              className="rounded-[9px] border border-line bg-panel px-2.5 py-1 text-[12.5px] font-medium text-ink2 transition hover:bg-hover hover:text-ink"
            >
              Inspect evidence
            </button>
            <button
              type="button"
              onClick={onClearSelection}
              className="rounded-[9px] border border-line bg-panel px-2.5 py-1 text-[12.5px] font-medium text-ink3 transition hover:bg-hover hover:text-ink"
            >
              Close
            </button>
          </div>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
          <RunStateMark state={run.state} />
          {run.outcome && <Chip tone="accent">{OUTCOME_LABELS[run.outcome]}</Chip>}
          {run.error_class && <Chip tone="caution">{run.error_class}</Chip>}
          {run.recovered && <Chip tone="neutral">Recovered</Chip>}
          {run.publication?.is_current === true && <Chip tone="accent">Current publication</Chip>}
          {run.awaiting_recovery === true && <Chip tone="caution">Awaiting recovery</Chip>}
          {run.cancel_requested_at !== null && <Chip tone="caution" dashed>Cancel requested</Chip>}
        </div>

        {hiddenByFilter && (
          <p className="m-0 mt-4 rounded-[10px] border border-line bg-panel2 px-3 py-2 text-[12.5px] text-ink2">
            Run #{formatInt(run.run_id)} is hidden by the active run filters. Showing its details anyway.{' '}
            <button type="button" onClick={onClearFilters} className="font-medium text-accent underline">
              Clear filters
            </button>
          </p>
        )}
      </section>

      <Panel title="Run details">
        <Facts
          rows={[
            ['Run ID', <span key="id" className="num font-mono">#{formatInt(run.run_id)}</span>],
            ['State', <RunStateMark key="st" state={run.state} />],
            ['Source', formatDatasetSource(run.source)],
            ['Outcome', run.outcome ? OUTCOME_LABELS[run.outcome] : <span className="text-ink3">None</span>],
            [
              'Error class',
              run.error_class ? (
                <span className="text-danger">{formatErrorClass(run.error_class)}</span>
              ) : (
                <span className="text-ink3">None</span>
              ),
            ],
            ['Recovered', run.recovered ? 'Yes — finalized by recovery' : 'No'],
            ['Started at', <span key="sa" className="num font-mono text-[12.5px]">{run.started_at}</span>],
            [
              'Finished at',
              run.finished_at ? (
                <span className="num font-mono text-[12.5px]">{run.finished_at}</span>
              ) : (
                <span className="text-ink3">In progress</span>
              ),
            ],
            isRunning
              ? [
                  'Elapsed time',
                  <span key="el" className="num">
                    {formatDurationWithExact(run.elapsed_seconds, 'Unavailable (clock step or unreported)')}
                  </span>,
                ]
              : [
                  'Duration',
                  <span key="du" className="num">
                    {formatDurationWithExact(run.duration_seconds, 'Unavailable (clock step)')}
                  </span>,
                ],
            [
              'Cancel requested at',
              run.cancel_requested_at ? (
                <span className="num font-mono text-[12.5px] text-caution">{run.cancel_requested_at}</span>
              ) : (
                <span className="text-ink3">Not requested</span>
              ),
            ],
            [
              'Orchestration observed at',
              <span key="obs" className="num font-mono text-[12.5px] text-ink2">
                {orchestrationObservedAt}
              </span>,
            ],
          ]}
        />
      </Panel>

      <Panel
        title="Supervision and recovery"
        actions={supervisionEpistemic ? <EpistemicChip state={supervisionEpistemic} /> : undefined}
      >
        <Facts
          rows={[
            ['Supervision', SUPERVISION_LABELS[run.supervision]],
            [
              'Awaiting recovery',
              <span
                key="ar"
                className={run.awaiting_recovery === true ? 'font-medium text-caution' : undefined}
              >
                {formatAwaitingRecovery(run.state, run.supervision, run.awaiting_recovery)}
              </span>,
            ],
            ['Recovered', run.recovered ? 'Yes (finalized by a recovery pass)' : 'No'],
          ]}
        />
        {isRunning && run.awaiting_recovery === true && (
          <p className="m-0 mt-3 rounded-[10px] border border-caution bg-cautionsoft/40 px-3 py-2 text-[12.5px] leading-relaxed text-ink">
            Supervisor lock is not held past the 30 s grace window. This run remains in state{' '}
            <strong className="font-medium">Running</strong> (never relabelled interrupted) until recovery finalizes it.
          </p>
        )}
      </Panel>

      <Panel title="Run publication">
        {run.publication ? (
          <Facts
            rows={[
              ['Dataset version', <span key="dv" className={mono}>{run.publication.dataset_version}</span>],
              [
                'Published at',
                <span key="pa" className="num break-all font-mono text-[12.5px]">
                  {run.publication.published_at}
                </span>,
              ],
              ['Publish attempt', `Attempt ${formatInt(run.publication.publish_attempt)}`],
              [
                'Current status',
                <span
                  key="ic"
                  className={
                    run.publication.is_current === true
                      ? 'font-medium text-positive'
                      : run.publication.is_current === null
                        ? 'text-caution'
                        : 'text-ink2'
                  }
                >
                  {formatIsCurrent(run.publication.is_current, attribution)}
                </span>,
              ],
            ]}
          />
        ) : (
          <p className="m-0 text-[13px] leading-relaxed text-ink2">
            {run.outcome === 'already_current'
              ? 'No new dataset publication was written because the target version was already current.'
              : isRunning
                ? 'This run has not recorded a dataset publication.'
                : 'No dataset publication was recorded for this run.'}
          </p>
        )}
      </Panel>

      <Panel
        title="Stage attempts"
        description={`Chronological ledger of stage attempts (${formatInt(attemptSummary.total)} recorded: ${formatInt(attemptSummary.ingestCount)}/${OPERATIONS_INGEST_MAX_ATTEMPTS} ingest, ${formatInt(attemptSummary.publishCount)}/${OPERATIONS_PUBLISH_MAX_ATTEMPTS} publish; ${formatInt(attemptSummary.retries)} ${attemptSummary.retries === 1 ? 'retry' : 'retries'}).`}
      >
        {orderedAttempts.length === 0 ? (
          <p className="m-0 text-[13px] text-ink3">No stage attempts recorded for this run yet.</p>
        ) : (
          <div role="region" aria-label="Stage attempts table" tabIndex={0} className="overflow-x-auto">
            <table className="w-full min-w-[44rem] border-collapse">
              <caption className="sr-only">
                Chronological stage attempts for pipeline Run #{formatInt(run.run_id)}
              </caption>
              <thead>
                <tr className="border-b border-line">
                  <th scope="col" className={th}>Stage & attempt</th>
                  <th scope="col" className={th}>State</th>
                  <th scope="col" className={th}>Result</th>
                  <th scope="col" className={th}>Error class</th>
                  <th scope="col" className={th}>Started at</th>
                  <th scope="col" className={th}>Finished at</th>
                  <th scope="col" className={thNum}>Duration</th>
                  <th scope="col" className={th}>Evidence</th>
                </tr>
              </thead>
              <tbody>
                {orderedAttempts.map((attempt) => {
                  const key = `${attempt.stage}:${attempt.attempt}`
                  const isRetry = attempt.attempt > 1
                  return (
                    <tr key={key} className="border-b border-line last:border-0">
                      <th scope="row" className={`${td} whitespace-nowrap font-medium text-ink`}>
                        {STAGE_LABELS[attempt.stage]} · Attempt{' '}
                        <span className="num">{formatInt(attempt.attempt)}</span>
                        {isRetry && (
                          <span className="ml-1.5 rounded-[5px] border border-line bg-panel2 px-1.5 py-0.5 text-[11px] font-medium text-ink2">
                            Retry
                          </span>
                        )}
                      </th>
                      <td className={td}>
                        <AttemptStateMark state={attempt.state} compact />
                      </td>
                      <td className={`${td} whitespace-nowrap`}>
                        {attempt.result ? (
                          ATTEMPT_RESULT_LABELS[attempt.result]
                        ) : (
                          <span className="text-ink3">—</span>
                        )}
                      </td>
                      <td className={td}>
                        {attempt.error_class ? (
                          <span className="font-mono text-[12px] text-danger" title={formatErrorClass(attempt.error_class)}>
                            {attempt.error_class}
                          </span>
                        ) : (
                          <span className="text-ink3">None</span>
                        )}
                      </td>
                      <td className={`${td} num whitespace-nowrap font-mono text-[12px]`}>{attempt.started_at}</td>
                      <td className={`${td} num whitespace-nowrap font-mono text-[12px]`}>
                        {attempt.finished_at ?? <span className="font-sans text-ink3">In progress</span>}
                      </td>
                      <td className={tdNum}>
                        {attempt.state === 'running' ? (
                          <span className="text-ink3">In progress</span>
                        ) : (
                          formatDurationWithExact(attempt.duration_seconds, 'Unavailable')
                        )}
                      </td>
                      <td className={td}>
                        <button
                          type="button"
                          onClick={() => onInspect(`attempt:${run.run_id}:${attempt.stage}:${attempt.attempt}`)}
                          aria-label={`Inspect evidence for Run #${formatInt(run.run_id)} ${STAGE_LABELS[attempt.stage]} attempt ${formatInt(attempt.attempt)}`}
                          className="rounded-[8px] border border-line bg-panel px-2 py-0.5 text-[12px] font-medium text-ink2 transition hover:bg-hover hover:text-ink"
                        >
                          Inspect
                        </button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  )
}
