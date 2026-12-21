import { useRef } from 'react'
import type { ApiError } from '../api/errors'
import {
  OPERATIONS_RESPONSE_MAX_RUNS,
  OPERATIONS_RUN_STATES,
  type OperationsHealth,
  type OperationsPipeline,
  type OperationsPublicationComparison,
  type OperationsRunState,
} from '../api/operations-types'
import {
  orchestrationEpistemicState,
  publicationEpistemicState,
} from '../api/operations-validate'
import { formatInt } from '../lib/format'
import {
  ATTRIBUTION_LABELS,
  LEDGER_REASON_LABELS,
  LEDGER_STATE_LABELS,
  PUBLICATION_REASON_LABELS,
  describeAttribution,
  formatDatasetSource,
  formatPublishedAge,
} from '../lib/operationsLabels'
import { OPERATIONS_FIXTURE } from '../mock/operations'
import { EpistemicChip, RunStateMark } from './OperationsMarks'
import {
  ActiveRunSupervisionCard,
  LedgerUnavailableView,
  ObservationTimestampsPanel,
} from './OperationsPanels'
import { Chip, Panel } from './ui'

export { AttemptStateMark, EpistemicChip, RunStateMark } from './OperationsMarks'

const mono = 'font-mono text-[12.5px] break-all'

export interface PublicationComparisonBannerProps {
  comparison: OperationsPublicationComparison
  health: { data?: OperationsHealth; error?: ApiError; loading: boolean }
  pipeline: { data?: OperationsPipeline; error?: ApiError; loading: boolean }
  healthDisabled: boolean
  onReloadHealth: () => void
  onReloadAll: () => void
}

/**
 * Displays non-atomic cross-endpoint publication identity comparison between `/operations/health`
 * and `/operations/pipeline` at microsecond precision. Never merges responses into one snapshot
 * and never suppresses valid pipeline evidence when `/health` is unavailable or fails.
 */
export function PublicationComparisonBanner({
  comparison,
  health,
  pipeline,
  healthDisabled,
  onReloadHealth,
  onReloadAll,
}: PublicationComparisonBannerProps) {
  const sectionRef = useRef<HTMLElement>(null)

  const handleRetryHealth = () => {
    // Keep keyboard focus on this stable region before the transient Retry health button unmounts.
    sectionRef.current?.focus({ preventScroll: true })
    onReloadHealth()
  }

  if (comparison.status === 'different_publication') {
    const hPub = health.data?.publication
    const pPub = pipeline.data?.publication
    const fieldList = comparison.fields.join(' and ')
    return (
      <section
        ref={sectionRef}
        tabIndex={-1}
        aria-label="Cross-endpoint publication comparison"
        role="alert"
        className="rounded-[12px] border border-caution bg-cautionsoft/40 px-4 py-3.5 text-[13px] text-ink outline-none focus-visible:outline-2 focus-visible:outline-accent"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <p className="m-0 leading-relaxed">
              <strong className="font-medium text-caution">
                Publication mismatch between /health and /pipeline ({fieldList}).
              </strong>{' '}
              {comparison.reason} Responses were observed independently and are not merged; valid pipeline evidence below remains shown from{' '}
              <span className="font-mono text-[12px]">/api/v1/operations/pipeline</span>.
            </p>
          </div>
          <button
            type="button"
            onClick={onReloadAll}
            className="shrink-0 rounded-[9px] border border-line bg-panel px-3 py-1.5 text-[12.5px] font-medium text-accent transition hover:bg-hover"
          >
            Refresh both
          </button>
        </div>

        <div className="mt-3 grid gap-3 border-t border-caution/30 pt-3 md:grid-cols-2">
          <div className="min-w-0 rounded-[10px] border border-line bg-panel/80 px-3 py-2.5">
            <p className="m-0 text-[12px] font-medium text-ink2">/api/v1/operations/health</p>
            <dl className="m-0 mt-1.5 grid gap-1 text-[12px]">
              <div className="flex flex-wrap gap-x-2">
                <dt className="text-ink3">Version</dt>
                <dd className={`${mono} m-0 text-[11.5px] text-ink`}>{hPub?.dataset_version ?? 'Unavailable'}</dd>
              </div>
              <div className="flex flex-wrap gap-x-2">
                <dt className="text-ink3">Published at</dt>
                <dd className="num m-0 break-all font-mono text-[11.5px] text-ink">{hPub?.published_at ?? 'Unavailable'}</dd>
              </div>
              <div className="flex flex-wrap gap-x-2">
                <dt className="text-ink3">Observed at</dt>
                <dd className="num m-0 break-all font-mono text-[11.5px] text-ink2">{comparison.observed_at[0]}</dd>
              </div>
            </dl>
          </div>

          <div className="min-w-0 rounded-[10px] border border-line bg-panel/80 px-3 py-2.5">
            <p className="m-0 text-[12px] font-medium text-ink2">/api/v1/operations/pipeline</p>
            <dl className="m-0 mt-1.5 grid gap-1 text-[12px]">
              <div className="flex flex-wrap gap-x-2">
                <dt className="text-ink3">Version</dt>
                <dd className={`${mono} m-0 text-[11.5px] text-ink`}>{pPub?.dataset_version ?? 'Unavailable'}</dd>
              </div>
              <div className="flex flex-wrap gap-x-2">
                <dt className="text-ink3">Published at</dt>
                <dd className="num m-0 break-all font-mono text-[11.5px] text-ink">{pPub?.published_at ?? 'Unavailable'}</dd>
              </div>
              <div className="flex flex-wrap gap-x-2">
                <dt className="text-ink3">Observed at</dt>
                <dd className="num m-0 break-all font-mono text-[11.5px] text-ink2">{comparison.observed_at[1]}</dd>
              </div>
            </dl>
          </div>
        </div>
      </section>
    )
  }

  if (comparison.status === 'same_publication') {
    return (
      <section
        ref={sectionRef}
        tabIndex={-1}
        aria-label="Cross-endpoint publication comparison"
        role="status"
        className="rounded-[12px] border border-line bg-panel2 px-4 py-3 text-[12.5px] text-ink2 outline-none focus-visible:outline-2 focus-visible:outline-accent"
      >
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <Chip tone="accent">Matching publication across /health and /pipeline</Chip>
            <span className="text-ink3">
              {comparison.same_observation_instant
                ? 'Same observation instant'
                : 'Observed independently (separate cache timestamps, not an atomic snapshot)'}
            </span>
          </div>
        </div>
        <dl className="m-0 mt-2 grid gap-x-6 gap-y-1 sm:grid-cols-[minmax(0,11.5rem)_minmax(0,1fr)]">
          <dt className="text-ink3">Matched dataset version</dt>
          <dd className={`${mono} m-0 min-w-0 text-[12px] text-ink`}>{comparison.dataset_version}</dd>
          <dt className="text-ink3">Matched published at</dt>
          <dd className="num m-0 min-w-0 break-all font-mono text-[12px] text-ink">{comparison.published_at}</dd>
          <dt className="text-ink3">Health observed at</dt>
          <dd className="num m-0 min-w-0 break-all font-mono text-[12px] text-ink2">{comparison.observed_at[0]}</dd>
          <dt className="text-ink3">Pipeline observed at</dt>
          <dd className="num m-0 min-w-0 break-all font-mono text-[12px] text-ink2">{comparison.observed_at[1]}</dd>
        </dl>
      </section>
    )
  }

  // status === 'unknown'
  if (health.loading && !health.data) {
    return (
      <section
        ref={sectionRef}
        tabIndex={-1}
        aria-label="Cross-endpoint publication comparison"
        role="status"
        className="rounded-[12px] border border-line bg-panel2 px-4 py-2.5 text-[12.5px] text-ink2 outline-none focus-visible:outline-2 focus-visible:outline-accent"
      >
        <p className="m-0 leading-relaxed">
          <strong className="font-medium text-ink">Cross-endpoint publication comparison pending.</strong> Waiting for{' '}
          <span className="font-mono text-[12px]">/api/v1/operations/health</span>; pipeline evidence below is shown independently.
        </p>
      </section>
    )
  }

  if (health.error) {
    return (
      <section
        ref={sectionRef}
        tabIndex={-1}
        aria-label="Cross-endpoint publication comparison"
        role="status"
        className="rounded-[12px] border border-line bg-panel2 px-4 py-3 text-[12.5px] text-ink2 outline-none focus-visible:outline-2 focus-visible:outline-accent"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <p className="m-0 leading-relaxed">
              <strong className="font-medium text-ink">
                Cross-endpoint publication comparison is unknown (/health unavailable).
              </strong>{' '}
              {healthDisabled
                ? 'The server returned 404 NOT_FOUND for /api/v1/operations/health (routes may be disabled, request headers may have been refused, or the route may not exist on this server).'
                : `${health.error.message} (${health.error.code}).`}{' '}
              {health.error.requestId && <span className="num text-ink3">Request ID {health.error.requestId}. </span>}
              Valid pipeline evidence below remains shown independently from{' '}
              <span className="font-mono text-[12px]">/api/v1/operations/pipeline</span>.
            </p>
          </div>
          <button
            type="button"
            onClick={handleRetryHealth}
            className="shrink-0 rounded-[9px] border border-line bg-panel px-2.5 py-1 text-[12.5px] font-medium text-accent transition hover:bg-hover"
          >
            Retry health
          </button>
        </div>
      </section>
    )
  }

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      aria-label="Cross-endpoint publication comparison"
      role="status"
      className="rounded-[12px] border border-line bg-panel2 px-4 py-3 text-[12.5px] text-ink2 outline-none focus-visible:outline-2 focus-visible:outline-accent"
    >
      <p className="m-0 leading-relaxed">
        <strong className="font-medium text-ink">Cross-endpoint publication comparison is unknown.</strong>{' '}
        {comparison.reason}
      </p>
      {(comparison.observed_at[0] || comparison.observed_at[1]) && (
        <dl className="m-0 mt-2 grid gap-x-6 gap-y-1 sm:grid-cols-[minmax(0,11.5rem)_minmax(0,1fr)]">
          <dt className="text-ink3">Health observed at</dt>
          <dd className="num m-0 min-w-0 break-all font-mono text-[12px] text-ink2">
            {comparison.observed_at[0] ?? 'Unavailable'}
          </dd>
          <dt className="text-ink3">Pipeline observed at</dt>
          <dd className="num m-0 min-w-0 break-all font-mono text-[12px] text-ink2">
            {comparison.observed_at[1] ?? 'Unavailable'}
          </dd>
        </dl>
      )}
    </section>
  )
}

export interface EngineeringSummaryProps {
  pipeline: OperationsPipeline
  health: { data?: OperationsHealth; error?: ApiError; loading: boolean }
  healthDisabled: boolean
  publicationComparison: OperationsPublicationComparison
  mode: 'mock' | 'real'
  activeState?: OperationsRunState
  onToggleState: (state: OperationsRunState) => void
  onSelectRun: (runId: number) => void
  onReloadHealth: () => void
  onReloadAll: () => void
  onInspect: (itemId: string) => void
}

export function EngineeringSummary({
  pipeline,
  health,
  healthDisabled,
  publicationComparison,
  mode,
  activeState,
  onToggleState,
  onSelectRun,
  onReloadHealth,
  onReloadAll,
  onInspect,
}: EngineeringSummaryProps) {
  const pub = pipeline.publication
  const orch = pipeline.orchestration
  const cp = orch.current_publication
  const pubEpistemic = publicationEpistemicState(pub)
  const orchEpistemic = orchestrationEpistemicState(orch)
  const fixture = mode === 'mock'

  const attributedRunInResponse =
    cp.attribution === 'attributed' && cp.run_id !== null
      ? orch.runs.some((r) => r.run_id === cp.run_id)
      : false

  return (
    <div className="grid gap-4">
      <PublicationComparisonBanner
        comparison={publicationComparison}
        health={health}
        pipeline={{ data: pipeline, error: undefined, loading: false }}
        healthDisabled={healthDisabled}
        onReloadHealth={onReloadHealth}
        onReloadAll={onReloadAll}
      />

      <ObservationTimestampsPanel
        items={[
          { label: 'Response generated', value: pipeline.generated_at },
          { label: 'Publication observed', value: pub.observed_at },
          { label: 'Orchestration observed', value: orch.observed_at },
          { label: 'dbt evidence observed', value: pipeline.dbt_evidence.observed_at },
        ]}
        legend={pipeline.evidence_legend}
      />

      <Panel
        title="Publication & attribution"
        description={pub.note}
        actions={
          <div className="flex flex-wrap items-center gap-3">
            <EpistemicChip state={pubEpistemic} />
            <Chip
              tone={cp.attribution === 'attributed' ? 'accent' : cp.attribution === 'publication_changed' || cp.attribution === 'unobserved' ? 'caution' : 'neutral'}
              dashed={cp.attribution !== 'attributed'}
            >
              {ATTRIBUTION_LABELS[cp.attribution]}
            </Chip>
            <button
              type="button"
              onClick={() => onInspect('publication')}
              className="rounded-[9px] border border-line bg-panel px-2.5 py-1 text-[12.5px] font-medium text-ink2 transition hover:bg-hover hover:text-ink"
            >
              Inspect evidence
            </button>
          </div>
        }
      >
        {pub.evidence === 'observed' ? (
          <dl className="m-0 grid gap-x-6 gap-y-2 text-[13px] sm:grid-cols-[minmax(0,11.5rem)_minmax(0,1fr)]">
            <dt className="text-ink3">Dataset version</dt>
            <dd className={`${mono} m-0 min-w-0 text-ink`}>{pub.dataset_version}</dd>
            <dt className="text-ink3">Source</dt>
            <dd className="m-0 min-w-0 text-ink">{formatDatasetSource(pub.source!)}</dd>
            <dt className="text-ink3">Published at</dt>
            <dd className="num m-0 min-w-0 break-all font-mono text-[12.5px] text-ink">{pub.published_at}</dd>
            <dt className="text-ink3">Published age</dt>
            <dd className="num m-0 min-w-0 text-ink">{formatPublishedAge(pub.published_age_seconds)}</dd>
            <dt className="text-ink3">Historical coverage</dt>
            <dd className="num m-0 min-w-0 text-ink">
              {pub.coverage!.start_date} to {pub.coverage!.end_date}{' '}
              <span className="text-ink3">(historical dataset dates, not a staleness signal)</span>
            </dd>
            <dt className="text-ink3">Publication observed at</dt>
            <dd className="num m-0 min-w-0 break-all font-mono text-[12.5px] text-ink2">{pub.observed_at}</dd>
          </dl>
        ) : (
          <dl className="m-0 grid gap-x-6 gap-y-2 text-[13px] sm:grid-cols-[minmax(0,11.5rem)_minmax(0,1fr)]">
            <dt className="text-ink3">Publication state</dt>
            <dd className="m-0 min-w-0 text-ink">
              {pub.reason ? PUBLICATION_REASON_LABELS[pub.reason] : 'Unavailable'}{' '}
              {pub.reason && <span className="font-mono text-[12px] text-ink3">({pub.reason})</span>}
            </dd>
            <dt className="text-ink3">Dataset identity</dt>
            <dd className="m-0 min-w-0 text-ink3">Unavailable (no published dataset identity observed)</dd>
            <dt className="text-ink3">Publication observed at</dt>
            <dd className="num m-0 min-w-0 break-all font-mono text-[12.5px] text-ink2">{pub.observed_at}</dd>
          </dl>
        )}

        <div className="mt-4 border-t border-line pt-3.5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <h3 className="m-0 text-[13px] font-medium text-ink">Run attribution</h3>
              <p className="m-0 mt-1 text-[13px] leading-relaxed text-ink2">{describeAttribution(cp, pub)}</p>
            </div>
            {cp.attribution === 'attributed' && cp.run_id !== null && (
              <button
                type="button"
                onClick={() => onSelectRun(cp.run_id!)}
                className="shrink-0 rounded-[9px] border border-line bg-panel px-2.5 py-1 text-[12.5px] font-medium text-accent transition hover:bg-hover"
              >
                {attributedRunInResponse ? `Select Run #${formatInt(cp.run_id)}` : `Check Run #${formatInt(cp.run_id)}`}
              </button>
            )}
          </div>
          {cp.attribution === 'attributed' && cp.run_id !== null && !attributedRunInResponse && (
            <p className="m-0 mt-1.5 text-[12px] text-ink3">
              Run #{formatInt(cp.run_id)} is inside the 50-run recent window but outside the newest {OPERATIONS_RESPONSE_MAX_RUNS} returned runs.
            </p>
          )}
          {cp.dataset_version !== null && cp.published_at !== null && (
            <dl className="m-0 mt-2.5 grid gap-x-6 gap-y-1.5 text-[12.5px] sm:grid-cols-[minmax(0,11.5rem)_minmax(0,1fr)]">
              <dt className="text-ink3">Matched version</dt>
              <dd className={`${mono} m-0 min-w-0 text-ink2`}>{cp.dataset_version}</dd>
              <dt className="text-ink3">Matched published at</dt>
              <dd className="num m-0 min-w-0 break-all font-mono text-[12px] text-ink2">{cp.published_at}</dd>
            </dl>
          )}
        </div>

        {fixture && (
          <details className="mt-4 border-t border-line pt-3 text-[12.5px] text-ink2">
            <summary className="cursor-pointer font-medium text-ink">About this fixture</summary>
            <dl className="m-0 mt-2 grid gap-x-6 gap-y-1.5 sm:grid-cols-[minmax(0,11.5rem)_minmax(0,1fr)]">
              <dt className="text-ink3">Fixture provenance</dt>
              <dd className={`${mono} m-0 min-w-0`}>{OPERATIONS_FIXTURE.kind}</dd>
              <dt className="text-ink3">Backend contract commit</dt>
              <dd className={`${mono} m-0 min-w-0`}>{OPERATIONS_FIXTURE.backend_contract_commit}</dd>
              <dt className="text-ink3">Endpoints modeled</dt>
              <dd className={`${mono} m-0 min-w-0`}>{OPERATIONS_FIXTURE.endpoints.join(', ')}</dd>
              <dt className="text-ink3">Live warehouse read</dt>
              <dd className="m-0 min-w-0">No — {OPERATIONS_FIXTURE.note}</dd>
            </dl>
          </details>
        )}
      </Panel>

      {orch.active_run && (
        <ActiveRunSupervisionCard
          activeRun={orch.active_run}
          headingLevel={2}
          asSection
          action={
            <button
              type="button"
              onClick={() => onSelectRun(orch.active_run!.run_id)}
              className="shrink-0 rounded-[9px] border border-line bg-panel px-2.5 py-1 text-[12.5px] font-medium text-accent transition hover:bg-hover"
            >
              Inspect Run #{formatInt(orch.active_run.run_id)}
            </button>
          }
        />
      )}

      <Panel
        title="Recent orchestration window"
        description={orch.note}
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
          <>
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="rounded-[12px] border border-line bg-panel2 px-4 py-3">
                <p className="m-0 text-[12px] font-medium text-ink3">Recent window</p>
                <p className="num display m-0 mt-1 text-[24px] text-ink">
                  {formatInt(orch.window.runs)}{' '}
                  <span className="text-[15px] font-normal text-ink3">/ {formatInt(orch.window.max_runs)} max</span>
                </p>
                <p className="m-0 mt-1 text-[12px] text-ink3">
                  {orch.window.truncated
                    ? `Truncated at ${formatInt(orch.window.max_runs)} runs; returning newest ${formatInt(orch.runs.length)} (no lifetime totals)`
                    : orch.window.runs > orch.runs.length
                      ? `Returning newest ${formatInt(orch.runs.length)} of ${formatInt(orch.window.runs)} runs (cap ${OPERATIONS_RESPONSE_MAX_RUNS})`
                      : `All ${formatInt(orch.runs.length)} window ${orch.runs.length === 1 ? 'run' : 'runs'} returned`}
                </p>
              </div>

              <div className="rounded-[12px] border border-line bg-panel2 px-4 py-3">
                <p className="m-0 text-[12px] font-medium text-ink3">Recovered in window</p>
                <p className="num display m-0 mt-1 text-[24px] text-ink">{formatInt(orch.totals.recovered)}</p>
                <p className="m-0 mt-1 text-[12px] text-ink3">
                  Runs finalized by recovery within the recent window
                </p>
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

            <div className="mt-4">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <h3 className="m-0 text-[13px] font-medium text-ink">Window totals by state</h3>
                <span className="text-[12px] text-ink3">
                  Scope: recent_window · Select a state to filter the returned runs below
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
                {OPERATIONS_RUN_STATES.map((state) => {
                  const count = orch.totals![state]
                  const selected = activeState === state
                  return (
                    <button
                      key={state}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => onToggleState(state)}
                      className={`flex flex-col items-start gap-1 rounded-[10px] border px-3 py-2 text-left transition ${
                        selected ? 'border-accent bg-accentsoft/60 text-ink' : 'border-line bg-panel hover:bg-hover'
                      }`}
                    >
                      <RunStateMark state={state} compact />
                      <span className="num text-[18px] font-medium text-ink">{formatInt(count)}</span>
                    </button>
                  )
                })}
              </div>
            </div>
          </>
        )}
      </Panel>
    </div>
  )
}
