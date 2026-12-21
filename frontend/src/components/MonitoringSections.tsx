import {
  OPERATIONS_CHECK_STATUSES,
  OPERATIONS_RESPONSE_MAX_RUNS,
  OPERATIONS_RUN_STATES,
  type OperationsCheckStatus,
  type OperationsHealth,
} from '../api/operations-types'
import {
  orchestrationEpistemicState,
  retainedEvidenceEpistemicState,
} from '../api/operations-validate'
import { formatInt } from '../lib/format'
import {
  ATTRIBUTION_LABELS,
  LEDGER_REASON_LABELS,
  LEDGER_STATE_LABELS,
  OPERATIONS_AVAILABILITY_LABELS,
  STATUS_LABELS,
  describeAttribution,
  describeQualityAvailability,
} from '../lib/operationsLabels'
import { engineeringHash } from '../state/useOperations'
import { EpistemicChip, RunStateMark } from './OperationsMarks'
import { ActiveRunSupervisionCard, LedgerUnavailableView } from './OperationsPanels'
import { Chip, Panel, StateMessage } from './ui'

const mono = 'font-mono text-[12.5px] break-all'

const CHECK_STATUS_STYLE: Record<OperationsCheckStatus, { glyph: string; text: string }> = {
  passed: { glyph: '✓', text: 'text-positive' },
  failed: { glyph: '✕', text: 'text-danger' },
  errored: { glyph: '!', text: 'text-danger' },
  skipped: { glyph: '»', text: 'text-caution' },
  not_executed: { glyph: '○', text: 'text-caution' },
  unavailable: { glyph: '—', text: 'text-ink3' },
}

function CheckStatusMark({ status }: { status: OperationsCheckStatus }) {
  const st = CHECK_STATUS_STYLE[status]
  return (
    <span className={`inline-flex items-center gap-1.5 whitespace-nowrap text-[12px] font-medium ${st.text}`}>
      <span aria-hidden className="inline-block w-3 text-center font-mono text-[12px] leading-none">
        {st.glyph}
      </span>
      {STATUS_LABELS[status]}
    </span>
  )
}

export interface MonitoringSectionsProps {
  health: OperationsHealth
  onInspect: (itemId: string) => void
}

export function MonitoringSections({ health, onInspect }: MonitoringSectionsProps) {
  const qual = health.quality
  const orch = health.orchestration
  const pub = health.publication
  const cp = orch.current_publication

  const qualEpistemic = retainedEvidenceEpistemicState(qual)
  const orchEpistemic = orchestrationEpistemicState(orch)
  const qualityLinkSupported = health.components.quality_inventory === 'loaded'

  return (
    <div className="grid gap-4">
      <Panel
        title="Quality status"
        description={`${qual.note} Retained build-time counts do not alone certify the entire publication gate; unavailable and not-executed checks are never counted as passing.`}
        actions={
          <div className="flex flex-wrap items-center gap-3">
            <EpistemicChip state={qualEpistemic} />
            <Chip
              tone={qual.availability === 'retained' ? 'accent' : 'caution'}
              dashed={qual.availability !== 'retained'}
            >
              {OPERATIONS_AVAILABILITY_LABELS[qual.availability]}
            </Chip>
            {qualityLinkSupported && (
              <a
                href="#quality"
                className="rounded-[9px] border border-line bg-panel px-2.5 py-1 text-[12.5px] font-medium text-accent transition hover:bg-hover"
              >
                Open Quality Center
              </a>
            )}
            <button
              type="button"
              onClick={() => onInspect('quality')}
              className="rounded-[9px] border border-line bg-panel px-2.5 py-1 text-[12.5px] font-medium text-ink2 transition hover:bg-hover hover:text-ink"
            >
              Inspect evidence
            </button>
          </div>
        }
      >
        <dl className="m-0 grid gap-x-6 gap-y-2 text-[13px] sm:grid-cols-[minmax(0,11.5rem)_minmax(0,1fr)]">
          <dt className="text-ink3">Quality observed at</dt>
          <dd className="num m-0 min-w-0 break-all font-mono text-[12.5px] text-ink2">{qual.observed_at}</dd>
          <dt className="text-ink3">Matched dataset version</dt>
          <dd className={`${mono} m-0 min-w-0 text-ink`}>
            {qual.dataset_version ?? <span className="font-sans text-ink3">Withheld / unavailable</span>}
          </dd>
        </dl>

        {qual.declared !== null && qual.by_status !== null && qual.coverage !== null ? (
          <div className="mt-4 border-t border-line pt-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="rounded-[12px] border border-line bg-panel2 px-4 py-3">
                <p className="m-0 text-[12px] font-medium text-ink3">Executed vs declared</p>
                <p className="num display m-0 mt-1 text-[24px] text-ink">
                  {formatInt(qual.coverage.executed)}{' '}
                  <span className="text-[15px] font-normal text-ink3">/ {formatInt(qual.coverage.declared)}</span>
                </p>
                <p className="m-0 mt-1 text-[12px] text-ink3">Passed, failed, or errored checks</p>
              </div>
              <div className="rounded-[12px] border border-line bg-panel2 px-4 py-3">
                <p className="m-0 text-[12px] font-medium text-ink3">Passed checks</p>
                <p className="num display m-0 mt-1 text-[24px] text-ink">
                  {formatInt(qual.by_status.passed)}{' '}
                  <span className="text-[15px] font-normal text-ink3">/ {formatInt(qual.declared)}</span>
                </p>
                <p className="m-0 mt-1 text-[12px] text-ink3">
                  {qual.by_status.unavailable > 0
                    ? `${formatInt(qual.by_status.unavailable)} unavailable (never counted as passing)`
                    : 'Explicit counts; no composite quality score'}
                </p>
              </div>
            </div>

            <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
              {OPERATIONS_CHECK_STATUSES.map((status) => {
                const count = qual.by_status![status]
                const content = (
                  <>
                    <CheckStatusMark status={status} />
                    <span className="num text-[18px] font-medium text-ink">{formatInt(count)}</span>
                  </>
                )
                return qualityLinkSupported ? (
                  <a
                    key={status}
                    href={`#quality?status=${status}`}
                    className="flex flex-col items-start gap-1 rounded-[10px] border border-line bg-panel px-3 py-2 text-left transition hover:bg-hover"
                  >
                    {content}
                  </a>
                ) : (
                  <div
                    key={status}
                    className="flex flex-col items-start gap-1 rounded-[10px] border border-line bg-panel2 px-3 py-2"
                  >
                    {content}
                  </div>
                )
              })}
            </div>
          </div>
        ) : (
          <div className="mt-4 border-t border-line pt-4">
            <StateMessage
              compact
              kind="unavailable"
              title={`Quality check counts unavailable (${OPERATIONS_AVAILABILITY_LABELS[qual.availability]})`}
              message={`${describeQualityAvailability(qual.availability)} Unavailable evidence is never read as healthy or as failed.`}
            />
          </div>
        )}
      </Panel>

      <Panel
        title="Pipeline monitoring"
        description="Bounded recent-window orchestration summary (max 50 runs). Carries no lifetime totals and never infers ongoing liveness beyond recorded supervision state."
        actions={
          <div className="flex flex-wrap items-center gap-3">
            <EpistemicChip state={orchEpistemic} />
            {orch.state === 'unavailable' && orch.reason ? (
              <Chip tone="caution" dashed>
                {LEDGER_REASON_LABELS[orch.reason]}
              </Chip>
            ) : orch.state !== 'observed' && orch.state !== 'unavailable' ? (
              <Chip tone={orch.state === 'empty' ? 'neutral' : 'caution'} dashed>
                {LEDGER_STATE_LABELS[orch.state]}
              </Chip>
            ) : null}
            <a
              href="#engineering"
              className="rounded-[9px] border border-line bg-panel px-2.5 py-1 text-[12.5px] font-medium text-accent transition hover:bg-hover"
            >
              Open Engineering
            </a>
            <button
              type="button"
              onClick={() => onInspect('orchestration')}
              className="rounded-[9px] border border-line bg-panel px-2.5 py-1 text-[12.5px] font-medium text-ink2 transition hover:bg-hover hover:text-ink"
            >
              Inspect evidence
            </button>
          </div>
        }
      >
        {orch.evidence === 'unavailable' || !orch.window || !orch.totals ? (
          <LedgerUnavailableView state={orch.state} reason={orch.reason} observedAt={orch.observed_at} />
        ) : (
          <div className="grid gap-4">
            {orch.active_run && (
              <ActiveRunSupervisionCard
                activeRun={orch.active_run}
                headingLevel={3}
                action={
                  <a
                    href={engineeringHash({ run: orch.active_run.run_id })}
                    className="shrink-0 rounded-[9px] border border-line bg-panel px-2.5 py-1 text-[12.5px] font-medium text-accent transition hover:bg-hover"
                  >
                    Inspect Run #{formatInt(orch.active_run.run_id)} in Engineering
                  </a>
                }
              />
            )}

            <div className="grid gap-3 sm:grid-cols-3">
              <div className="rounded-[12px] border border-line bg-panel2 px-4 py-3">
                <p className="m-0 text-[12px] font-medium text-ink3">Recent window</p>
                <p className="num display m-0 mt-1 text-[24px] text-ink">
                  {formatInt(orch.window.runs)}{' '}
                  <span className="text-[15px] font-normal text-ink3">/ {formatInt(orch.window.max_runs)} max</span>
                </p>
                <p className="m-0 mt-1 text-[12px] text-ink3">
                  {orch.window.truncated
                    ? `Truncated at ${formatInt(orch.window.max_runs)} runs (no lifetime totals)`
                    : orch.state === 'empty'
                      ? 'Ledger readable with 0 recorded runs'
                      : 'Scope: recent_window (no lifetime totals)'}
                </p>
              </div>

              <div className="rounded-[12px] border border-line bg-panel2 px-4 py-3">
                <p className="m-0 text-[12px] font-medium text-ink3">Recovered in window</p>
                <p className="num display m-0 mt-1 text-[24px] text-ink">{formatInt(orch.totals.recovered)}</p>
                <p className="m-0 mt-1 text-[12px] text-ink3">Runs finalized by recovery within window</p>
              </div>

              <div className="rounded-[12px] border border-line bg-panel2 px-4 py-3">
                <p className="m-0 text-[12px] font-medium text-ink3">Last success in window</p>
                <p className="num m-0 mt-1 break-all font-mono text-[13px] font-medium leading-snug text-ink">
                  {orch.last_success_in_window_finished_at ?? 'None in recent window'}
                </p>
                <p className="m-0 mt-1 text-[12px] text-ink3">
                  Observed at <span className="font-mono">{orch.observed_at}</span>
                </p>
              </div>
            </div>

            <div>
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <h3 className="m-0 text-[13px] font-medium text-ink">Recent-window totals by state</h3>
                <span className="text-[12px] text-ink3">
                  Totals cover up to {formatInt(orch.window.max_runs)} recent runs; selecting a state opens Engineering filtered to the newest {OPERATIONS_RESPONSE_MAX_RUNS} returned runs
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
                {OPERATIONS_RUN_STATES.map((state) => (
                  <a
                    key={state}
                    href={engineeringHash({ state })}
                    className="flex flex-col items-start gap-1 rounded-[10px] border border-line bg-panel px-3 py-2 text-left transition hover:bg-hover"
                  >
                    <RunStateMark state={state} compact />
                    <span className="num text-[18px] font-medium text-ink">{formatInt(orch.totals![state])}</span>
                  </a>
                ))}
              </div>
            </div>

            <div className="border-t border-line pt-3.5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <h3 className="m-0 text-[13px] font-medium text-ink">Publication attribution</h3>
                    <Chip
                      tone={cp.attribution === 'attributed' ? 'accent' : cp.attribution === 'publication_changed' || cp.attribution === 'unobserved' ? 'caution' : 'neutral'}
                      dashed={cp.attribution !== 'attributed'}
                    >
                      {ATTRIBUTION_LABELS[cp.attribution]}
                    </Chip>
                  </div>
                  <p className="m-0 mt-1 text-[13px] leading-relaxed text-ink2">{describeAttribution(cp, pub)}</p>
                </div>
                {cp.attribution === 'attributed' && cp.run_id !== null && (
                  <a
                    href={engineeringHash({ run: cp.run_id })}
                    className="shrink-0 rounded-[9px] border border-line bg-panel px-2.5 py-1 text-[12.5px] font-medium text-accent transition hover:bg-hover"
                  >
                    Open Run #{formatInt(cp.run_id)} in Engineering
                  </a>
                )}
              </div>
            </div>
          </div>
        )}
      </Panel>
    </div>
  )
}
