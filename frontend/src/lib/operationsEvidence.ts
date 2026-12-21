import type { ApiError } from '../api/errors'
import {
  OPERATIONS_CHECK_STATUSES,
  OPERATIONS_HEALTH_PATH,
  OPERATIONS_PIPELINE_PATH,
  OPERATIONS_RESPONSE_MAX_RUNS,
  OPERATIONS_WINDOW_MAX_RUNS,
  type OperationsAttempt,
  type OperationsHealth,
  type OperationsPipeline,
  type OperationsPublicationComparison,
  type OperationsRun,
} from '../api/operations-types'
import {
  activeRunSupervisionEpistemicState,
  orchestrationEpistemicState,
  publicationEpistemicState,
  readinessPublicationEpistemicState,
  retainedEvidenceEpistemicState,
} from '../api/operations-validate'
import { OPERATIONS_FIXTURE } from '../mock/operations'
import type { EvidenceItem, EvidenceSource, Provenance } from '../state/evidence'
import type { EngineeringScope, OperationsRunsFilter } from '../state/useOperations'
import { formatInt } from './format'
import {
  ATTEMPT_RESULT_LABELS,
  ATTEMPT_STATE_LABELS,
  ATTRIBUTION_LABELS,
  COMPLETENESS_LABELS,
  COPILOT_STATE_LABELS,
  DATABASE_STATE_LABELS,
  EPISTEMIC_LABELS,
  LAB_STATE_LABELS,
  LEDGER_REASON_LABELS,
  LEDGER_STATE_LABELS,
  OPERATIONS_AVAILABILITY_LABELS,
  OPTIONAL_COMPONENT_LABELS,
  OUTCOME_LABELS,
  PUBLICATION_CHECK_LABELS,
  PUBLICATION_REASON_LABELS,
  READINESS_STATUS_LABELS,
  RUN_STATE_LABELS,
  STAGE_LABELS,
  STATUS_LABELS,
  SUPERVISION_LABELS,
  describeAttribution,
  describeCopilotState,
  describeDbtUnavailability,
  describeLabState,
  describeLedgerUnavailability,
  describeQualityAvailability,
  describeReadiness,
  formatAwaitingRecovery,
  formatDatasetSource,
  formatDurationWithExact,
  formatErrorClass,
  formatIsCurrent,
  formatPublishedAge,
  sortAttemptsChronologically,
  summarizeRunAttempts,
} from './operationsLabels'

export interface EngineeringEvidenceInput {
  scope: EngineeringScope
  filter: OperationsRunsFilter
  health: { data?: OperationsHealth; error?: ApiError; loading: boolean }
  pipeline: { data?: OperationsPipeline; error?: ApiError; loading: boolean }
  publicationComparison: OperationsPublicationComparison
  provenance: Provenance
}

const errText = (e: ApiError): string => `failed, ${e.code}${e.requestId ? `, request ${e.requestId}` : ''}`

function reqStatus(r: { data?: unknown; error?: ApiError; loading: boolean }): string {
  if (r.data !== undefined) return 'answered'
  if (r.error) return errText(r.error)
  return r.loading ? 'loading' : 'pending'
}

function provenanceFacts(provenance: Provenance): { label: string; value: string }[] {
  if (provenance === 'mock') {
    return [
      { label: 'Data mode', value: 'Offline fixture (synthetic operations evidence)' },
      { label: 'Fixture kind', value: OPERATIONS_FIXTURE.kind },
      { label: 'Contract commit', value: OPERATIONS_FIXTURE.backend_contract_commit.slice(0, 12) },
    ]
  }
  return [{ label: 'Data mode', value: 'Live DataPilot Operations API (read-only GET)' }]
}

function buildRunItem(
  run: OperationsRun,
  pipeline: OperationsPipeline,
  raw: string[],
  provenance: Provenance,
): EvidenceItem {
  const orderedAttempts = sortAttemptsChronologically(run.attempts)
  const attemptSummary = summarizeRunAttempts(orderedAttempts)
  const cp = pipeline.orchestration.current_publication
  const timingLabel = run.state === 'running' ? 'Elapsed time' : 'Duration'
  const timingValue =
    run.state === 'running'
      ? formatDurationWithExact(run.elapsed_seconds, 'Unavailable (clock step or unreported)')
      : formatDurationWithExact(run.duration_seconds, 'Unavailable (clock step)')

  const facts: { label: string; value: string }[] = [
    { label: 'Run ID', value: `#${formatInt(run.run_id)}` },
    { label: 'State', value: RUN_STATE_LABELS[run.state] },
    { label: 'Source', value: formatDatasetSource(run.source) },
    { label: 'Outcome', value: run.outcome ? OUTCOME_LABELS[run.outcome] : 'None' },
    { label: 'Error class', value: formatErrorClass(run.error_class) },
    { label: 'Recovered', value: run.recovered ? 'Yes' : 'No' },
    { label: 'Started at', value: run.started_at },
    { label: 'Finished at', value: run.finished_at ?? 'In progress' },
    { label: timingLabel, value: timingValue },
    ...(run.cancel_requested_at !== null
      ? [{ label: 'Cancel requested at', value: run.cancel_requested_at }]
      : []),
    { label: 'Supervision', value: SUPERVISION_LABELS[run.supervision] },
    {
      label: 'Awaiting recovery',
      value: formatAwaitingRecovery(run.state, run.supervision, run.awaiting_recovery),
    },
    ...(run.state === 'running'
      ? [
          {
            label: 'Supervision epistemic state',
            value: EPISTEMIC_LABELS[
              activeRunSupervisionEpistemicState({
                supervision: run.supervision as 'held' | 'not_held' | 'unknown',
                awaiting_recovery: run.awaiting_recovery,
              })
            ],
          },
        ]
      : []),
    {
      label: 'Stage attempts',
      value: `${formatInt(attemptSummary.total)} total (ingest ${formatInt(attemptSummary.ingestCount)}, publish ${formatInt(attemptSummary.publishCount)}, ${formatInt(attemptSummary.retries)} ${attemptSummary.retries === 1 ? 'retry' : 'retries'})`,
    },
  ]

  if (run.publication) {
    facts.push(
      { label: 'Published version', value: run.publication.dataset_version },
      { label: 'Published at', value: run.publication.published_at },
      { label: 'Publish attempt', value: `Attempt ${formatInt(run.publication.publish_attempt)}` },
      { label: 'Current publication', value: formatIsCurrent(run.publication.is_current, cp.attribution) },
    )
  } else {
    facts.push({ label: 'Run publication', value: 'None recorded for this run' })
  }

  facts.push(
    { label: 'Orchestration observed at', value: pipeline.orchestration.observed_at },
    ...provenanceFacts(provenance),
  )

  const summaryParts = [
    `Run #${formatInt(run.run_id)} (${formatDatasetSource(run.source)}) is ${RUN_STATE_LABELS[run.state].toLowerCase()}`,
  ]
  if (run.outcome) summaryParts.push(`with outcome ${OUTCOME_LABELS[run.outcome].toLowerCase()}`)
  if (run.error_class) summaryParts.push(`with error ${run.error_class}`)
  if (run.state === 'running' && run.awaiting_recovery === true) {
    summaryParts.push('and awaiting recovery while remaining in running state')
  }

  return {
    id: `run:${run.run_id}`,
    kind: 'Pipeline run',
    title: `Run #${formatInt(run.run_id)}`,
    value: RUN_STATE_LABELS[run.state],
    summary: `${summaryParts.join(' ')}. Recorded ${formatInt(attemptSummary.total)} stage ${attemptSummary.total === 1 ? 'attempt' : 'attempts'}.`,
    why:
      provenance === 'mock'
        ? 'Offline synthetic fixture matching the DP-06E orchestration contract. No live pipeline run or warehouse ledger was read.'
        : 'Read from the bounded pipeline orchestration ledger (newest 10 of up to 50 recent runs). Running runs with lost supervision are never relabelled interrupted until recovery finalizes them.',
    facts,
    raw,
    provenance,
  }
}

function buildAttemptItem(
  run: OperationsRun,
  attempt: OperationsAttempt,
  pipeline: OperationsPipeline,
  raw: string[],
  provenance: Provenance,
): EvidenceItem {
  const retryText = attempt.attempt > 1 ? `Retry #${formatInt(attempt.attempt - 1)}` : 'Initial attempt'
  const durationValue =
    attempt.state === 'running'
      ? 'In progress'
      : formatDurationWithExact(attempt.duration_seconds, 'Unavailable (clock step)')

  return {
    id: `attempt:${run.run_id}:${attempt.stage}:${attempt.attempt}`,
    kind: 'Stage attempt',
    title: `Run #${formatInt(run.run_id)} · ${STAGE_LABELS[attempt.stage]} attempt ${formatInt(attempt.attempt)}`,
    value: ATTEMPT_STATE_LABELS[attempt.state],
    summary: `${STAGE_LABELS[attempt.stage]} attempt ${formatInt(attempt.attempt)} (${retryText.toLowerCase()}) recorded state ${ATTEMPT_STATE_LABELS[attempt.state].toLowerCase()}${attempt.result ? ` (${ATTEMPT_RESULT_LABELS[attempt.result].toLowerCase()})` : ''}${attempt.error_class ? ` with error ${attempt.error_class}` : ''}.`,
    why:
      provenance === 'mock'
        ? 'Offline synthetic stage attempt fixture. No live ingest or dbt publish subprocess ran.'
        : 'Recorded in the pipeline attempt ledger (bounded to at most 3 ingest and 2 publish attempts per run). Clock-stepped durations remain null rather than negative or zero.',
    facts: [
      { label: 'Parent run', value: `#${formatInt(run.run_id)} (${RUN_STATE_LABELS[run.state]})` },
      { label: 'Stage', value: STAGE_LABELS[attempt.stage] },
      { label: 'Attempt', value: `${formatInt(attempt.attempt)} (${retryText})` },
      { label: 'State', value: ATTEMPT_STATE_LABELS[attempt.state] },
      { label: 'Result', value: attempt.result ? ATTEMPT_RESULT_LABELS[attempt.result] : 'None' },
      { label: 'Error class', value: formatErrorClass(attempt.error_class) },
      { label: 'Started at', value: attempt.started_at },
      { label: 'Finished at', value: attempt.finished_at ?? 'In progress' },
      { label: 'Duration', value: durationValue },
      { label: 'Orchestration observed at', value: pipeline.orchestration.observed_at },
      ...provenanceFacts(provenance),
    ],
    raw,
    provenance,
  }
}

function comparisonFacts(
  comparison: OperationsPublicationComparison,
  health: { data?: OperationsHealth; error?: ApiError; loading: boolean },
): { label: string; value: string }[] {
  const facts: { label: string; value: string }[] = []
  if (comparison.status === 'same_publication') {
    facts.push(
      {
        label: 'Cross-endpoint publication',
        value: comparison.same_observation_instant
          ? 'Same publication (matching version & microsecond timestamp, same observation instant)'
          : 'Same publication (matching version & microsecond timestamp, observed independently)',
      },
      { label: 'Health publication observed at', value: comparison.observed_at[0] },
    )
  } else if (comparison.status === 'different_publication') {
    facts.push(
      {
        label: 'Cross-endpoint publication',
        value: `Mismatch (${comparison.fields.join(', ')}): ${comparison.reason}`,
      },
      { label: 'Health publication observed at', value: comparison.observed_at[0] },
      { label: 'Health dataset version', value: health.data?.publication.dataset_version ?? 'Unavailable' },
      { label: 'Health published at', value: health.data?.publication.published_at ?? 'Unavailable' },
    )
  } else {
    const healthNote = health.error
      ? `Health request failed (${errText(health.error)})`
      : health.loading && !health.data
        ? 'Waiting for /api/v1/operations/health'
        : comparison.reason
    facts.push({ label: 'Cross-endpoint publication', value: `Unknown — ${healthNote}` })
    if (comparison.observed_at[0]) {
      facts.push({ label: 'Health publication observed at', value: comparison.observed_at[0] })
    }
  }
  return facts
}

/**
 * Builds the Horizon `EvidenceSource` for the Engineering workspace from the validated
 * `GET /api/v1/operations/pipeline` and `GET /api/v1/operations/health` responses. Preserves
 * independent observation timestamps, surfaces non-atomic cross-endpoint publication comparisons,
 * keeps historical dbt evidence distinct from durable orchestration history, and never fabricates
 * lifetime totals or suppresses valid pipeline evidence when `/health` is unavailable.
 */
export function engineeringEvidence({
  filter,
  health,
  pipeline,
  publicationComparison,
  provenance,
}: EngineeringEvidenceInput): EvidenceSource | undefined {
  const data = pipeline.data
  if (!data) return undefined

  const pipelineRaw = [`GET ${OPERATIONS_PIPELINE_PATH}  (${reqStatus(pipeline)})`]
  const raw = [...pipelineRaw, `GET ${OPERATIONS_HEALTH_PATH}  (${reqStatus(health)})`]
  const pub = data.publication
  const dbt = data.dbt_evidence
  const orch = data.orchestration
  const cp = orch.current_publication

  const pubEpistemic = publicationEpistemicState(pub)
  const dbtEpistemic = retainedEvidenceEpistemicState(dbt)
  const orchEpistemic = orchestrationEpistemicState(orch)

  const filterDesc = [
    filter.state ? `state=${filter.state}` : null,
    filter.source ? `source=${filter.source}` : null,
  ]
    .filter(Boolean)
    .join(', ')

  const scopeItem: EvidenceItem = {
    id: 'scope',
    kind: 'Workspace scope',
    title: 'Data Engineering Studio',
    value:
      orch.window !== null
        ? `${formatInt(orch.runs.length)} / ${formatInt(orch.window.runs)} recent runs`
        : LEDGER_STATE_LABELS[orch.state],
    summary: `Read-only pipeline operations snapshot from ${OPERATIONS_PIPELINE_PATH} cross-checked against ${OPERATIONS_HEALTH_PATH}. Publication is ${EPISTEMIC_LABELS[pubEpistemic].toLowerCase()}, orchestration ledger is ${LEDGER_STATE_LABELS[orch.state].toLowerCase()}, and dbt build evidence is ${OPERATIONS_AVAILABILITY_LABELS[dbt.availability].toLowerCase()}.`,
    why: `Sections come from independent backend caches and separate HTTP responses with distinct observed_at timestamps (never merged into an atomic snapshot). ${orch.note}`,
    facts: [
      { label: 'Pipeline generated at', value: data.generated_at },
      ...(health.data ? [{ label: 'Health generated at', value: health.data.generated_at }] : []),
      { label: 'Pipeline publication observed at', value: pub.observed_at },
      { label: 'dbt evidence observed at', value: dbt.observed_at },
      { label: 'Orchestration observed at', value: orch.observed_at },
      ...comparisonFacts(publicationComparison, health),
      { label: 'Publication epistemic state', value: EPISTEMIC_LABELS[pubEpistemic] },
      {
        label: 'Observed dataset version',
        value: pub.dataset_version ?? (pub.reason ? PUBLICATION_REASON_LABELS[pub.reason] : 'Unavailable'),
      },
      { label: 'Observed published at', value: pub.published_at ?? 'Unavailable' },
      { label: 'Publication attribution', value: ATTRIBUTION_LABELS[cp.attribution] },
      ...(cp.run_id !== null ? [{ label: 'Attributed run', value: `#${formatInt(cp.run_id)}` }] : []),
      { label: 'Orchestration ledger', value: `${LEDGER_STATE_LABELS[orch.state]} (${EPISTEMIC_LABELS[orchEpistemic]})` },
      ...(orch.window
        ? [
            {
              label: 'Recent window',
              value: `${formatInt(orch.window.runs)} / ${formatInt(orch.window.max_runs)} runs${orch.window.truncated ? ' (truncated)' : ''}; ${formatInt(orch.runs.length)} returned (cap ${OPERATIONS_RESPONSE_MAX_RUNS})`,
            },
          ]
        : []),
      {
        label: 'dbt evidence',
        value: `${OPERATIONS_AVAILABILITY_LABELS[dbt.availability]} (${EPISTEMIC_LABELS[dbtEpistemic]})`,
      },
      { label: 'Client filters (returned runs only)', value: filterDesc || 'None' },
      ...provenanceFacts(provenance),
    ],
    raw,
    provenance,
  }

  const items: Record<string, EvidenceItem> = {}

  items.publication = {
    id: 'publication',
    kind: 'Publication identity',
    title: 'Observed publication & attribution',
    value: pub.evidence === 'observed' ? ATTRIBUTION_LABELS[cp.attribution] : EPISTEMIC_LABELS[pubEpistemic],
    summary:
      pub.evidence === 'observed'
        ? `Observed publication ${pub.dataset_version} published at ${pub.published_at}. ${describeAttribution(cp, pub)}`
        : `${pub.note} ${describeAttribution(cp, pub)}`,
    why: `${pub.note} Attribution matches exact dataset_version and microsecond published_at against the bounded ${OPERATIONS_WINDOW_MAX_RUNS}-run orchestration window. Cross-endpoint comparison checks /health and /pipeline at microsecond precision without merging them.`,
    facts: [
      { label: 'Epistemic state', value: EPISTEMIC_LABELS[pubEpistemic] },
      { label: 'Pipeline publication observed at', value: pub.observed_at },
      ...(pub.evidence === 'observed'
        ? [
            { label: 'Dataset version', value: pub.dataset_version! },
            { label: 'Source', value: formatDatasetSource(pub.source!) },
            { label: 'Published at', value: pub.published_at! },
            { label: 'Published age', value: formatPublishedAge(pub.published_age_seconds) },
            {
              label: 'Historical coverage',
              value: `${pub.coverage!.start_date} to ${pub.coverage!.end_date}`,
            },
          ]
        : [
            {
              label: 'Unavailability reason',
              value: pub.reason ? `${PUBLICATION_REASON_LABELS[pub.reason]} (${pub.reason})` : 'Unavailable',
            },
          ]),
      ...comparisonFacts(publicationComparison, health),
      { label: 'Attribution', value: ATTRIBUTION_LABELS[cp.attribution] },
      ...(cp.run_id !== null ? [{ label: 'Attributed run ID', value: `#${formatInt(cp.run_id)}` }] : []),
      ...(cp.dataset_version !== null ? [{ label: 'Attributed version', value: cp.dataset_version }] : []),
      ...(cp.published_at !== null ? [{ label: 'Attributed published at', value: cp.published_at }] : []),
      ...provenanceFacts(provenance),
    ],
    raw,
    provenance,
  }

  const orchFacts: { label: string; value: string }[] = [
    { label: 'Epistemic state', value: EPISTEMIC_LABELS[orchEpistemic] },
    { label: 'Ledger state', value: LEDGER_STATE_LABELS[orch.state] },
    ...(orch.reason !== null
      ? [{ label: 'Ledger reason', value: `${LEDGER_REASON_LABELS[orch.reason]} (${orch.reason})` }]
      : []),
    { label: 'Observed at', value: orch.observed_at },
  ]

  if (orch.window && orch.totals) {
    orchFacts.push(
      {
        label: 'Window scope',
        value: `recent_window (${formatInt(orch.window.runs)} of max ${formatInt(orch.window.max_runs)}${orch.window.truncated ? ', truncated' : ''})`,
      },
      {
        label: 'Returned runs',
        value: `${formatInt(orch.runs.length)} newest runs (response cap ${OPERATIONS_RESPONSE_MAX_RUNS})`,
      },
      {
        label: 'Window totals',
        value: `Running ${formatInt(orch.totals.running)}, Succeeded ${formatInt(orch.totals.succeeded)}, Failed ${formatInt(orch.totals.failed)}, Cancelled ${formatInt(orch.totals.cancelled)}, Interrupted ${formatInt(orch.totals.interrupted)}`,
      },
      { label: 'Recovered in window', value: formatInt(orch.totals.recovered) },
      {
        label: 'Last success in window',
        value: orch.last_success_in_window_finished_at ?? 'None in recent window',
      },
    )
  }

  if (orch.active_run) {
    const ar = orch.active_run
    orchFacts.push(
      { label: 'Active run', value: `#${formatInt(ar.run_id)} (${formatDatasetSource(ar.source)})` },
      { label: 'Active supervision', value: SUPERVISION_LABELS[ar.supervision] },
      {
        label: 'Active awaiting recovery',
        value: formatAwaitingRecovery(ar.state, ar.supervision, ar.awaiting_recovery),
      },
      { label: 'Active elapsed', value: formatDurationWithExact(ar.elapsed_seconds, 'Unavailable') },
      ...(ar.cancel_requested_at !== null
        ? [{ label: 'Active cancel requested at', value: ar.cancel_requested_at }]
        : []),
    )
  }

  orchFacts.push(
    { label: 'Publication attribution', value: ATTRIBUTION_LABELS[cp.attribution] },
    ...provenanceFacts(provenance),
  )

  items.orchestration = {
    id: 'orchestration',
    kind: 'Orchestration ledger',
    title: 'Bounded pipeline run history',
    value:
      orch.window !== null
        ? `${formatInt(orch.window.runs)} / ${formatInt(orch.window.max_runs)} in window`
        : LEDGER_STATE_LABELS[orch.state],
    summary:
      orch.evidence === 'observed' && orch.window
        ? `Pipeline ledger reports ${formatInt(orch.window.runs)} ${orch.window.runs === 1 ? 'run' : 'runs'} in the recent window (returning newest ${formatInt(orch.runs.length)}). ${describeAttribution(cp, pub)}`
        : describeLedgerUnavailability(orch.state, orch.reason),
    why: orch.note,
    facts: orchFacts,
    raw: pipelineRaw,
    provenance,
  }

  const dbtFacts: { label: string; value: string }[] = [
    { label: 'Epistemic state', value: EPISTEMIC_LABELS[dbtEpistemic] },
    { label: 'Availability', value: OPERATIONS_AVAILABILITY_LABELS[dbt.availability] },
    { label: 'Observed at', value: dbt.observed_at },
    { label: 'Matched dataset version', value: dbt.dataset_version ?? 'Withheld / unavailable' },
  ]
  if (dbt.last_run) {
    const lr = dbt.last_run
    dbtFacts.push(
      { label: 'Completeness', value: COMPLETENESS_LABELS[lr.completeness] },
      { label: 'Started at', value: lr.started_at },
      { label: 'Recorded at', value: lr.recorded_at },
      { label: 'Duration', value: formatDurationWithExact(lr.duration_seconds) },
      {
        label: 'Models',
        value: `Succeeded ${formatInt(lr.models.success)}, Errored ${formatInt(lr.models.error)}, Skipped ${formatInt(lr.models.skipped)}, Not executed ${formatInt(lr.models.not_executed)}`,
      },
    )
  } else {
    dbtFacts.push({
      label: 'Reason',
      value: dbt.reason ? `${OPERATIONS_AVAILABILITY_LABELS[dbt.reason]} (${dbt.reason})` : 'Unavailable',
    })
  }
  dbtFacts.push(...provenanceFacts(provenance))

  items.dbt_evidence = {
    id: 'dbt_evidence',
    kind: 'Historical dbt evidence',
    title: 'Retained dbt build evidence',
    value: dbt.last_run ? COMPLETENESS_LABELS[dbt.last_run.completeness] : OPERATIONS_AVAILABILITY_LABELS[dbt.availability],
    summary: dbt.last_run
      ? `Historical dbt build recorded for the current publication: ${formatInt(dbt.last_run.models.success)} succeeded, ${formatInt(dbt.last_run.models.error)} errored, ${formatInt(dbt.last_run.models.skipped)} skipped, ${formatInt(dbt.last_run.models.not_executed)} not executed.`
      : describeDbtUnavailability(dbt.reason),
    why: `${data.evidence_legend.historical} ${dbt.history}`,
    facts: dbtFacts,
    raw: pipelineRaw,
    provenance,
  }

  for (const run of orch.runs) {
    items[`run:${run.run_id}`] = buildRunItem(run, data, pipelineRaw, provenance)
    for (const attempt of sortAttemptsChronologically(run.attempts)) {
      items[`attempt:${run.run_id}:${attempt.stage}:${attempt.attempt}`] = buildAttemptItem(
        run,
        attempt,
        data,
        pipelineRaw,
        provenance,
      )
    }
  }

  return { scope: scopeItem, items }
}

export interface MonitoringEvidenceInput {
  health: { data?: OperationsHealth; error?: ApiError; loading: boolean }
  provenance: Provenance
}

/**
 * Builds the Horizon `EvidenceSource` for the System Monitoring workspace from the validated
 * `GET /api/v1/operations/health` response. Preserves independent cache observation timestamps
 * (light probe, heavy cache, orchestration cache), distinguishes observed/historical/unknown/unavailable
 * evidence, and never fabricates uptime, latency, traffic, health scores, or lifetime totals.
 */
export function monitoringEvidence({ health, provenance }: MonitoringEvidenceInput): EvidenceSource | undefined {
  const data = health.data
  if (!data) return undefined

  const raw = [`GET ${OPERATIONS_HEALTH_PATH}  (${reqStatus(health)})`]
  const r = data.readiness
  const pub = data.publication
  const comp = data.components
  const qual = data.quality
  const orch = data.orchestration
  const cp = orch.current_publication

  const pubEpistemic = publicationEpistemicState(pub)
  const pubCheckEpistemic = readinessPublicationEpistemicState(r.checks.publication)
  const qualEpistemic = retainedEvidenceEpistemicState(qual)
  const orchEpistemic = orchestrationEpistemicState(orch)

  const scopeItem: EvidenceItem = {
    id: 'scope',
    kind: 'Workspace scope',
    title: 'System Monitoring',
    value: READINESS_STATUS_LABELS[r.status],
    summary: `Read-only operational health snapshot from ${OPERATIONS_HEALTH_PATH}. Readiness is ${READINESS_STATUS_LABELS[r.status].toLowerCase()}, database is ${DATABASE_STATE_LABELS[r.checks.database].toLowerCase()}, publication is ${EPISTEMIC_LABELS[pubEpistemic].toLowerCase()}, and pipeline ledger is ${LEDGER_STATE_LABELS[orch.state].toLowerCase()}.`,
    why: 'Readiness/publication (light probe), components/quality (heavy cache), and orchestration ledger refresh on independent backend caches with distinct observed_at timestamps. No uptime, traffic, latency, composite health score, or lifetime totals exist on this contract.',
    facts: [
      { label: 'Response generated at', value: data.generated_at },
      { label: 'Readiness & publication observed at', value: r.observed_at },
      { label: 'Components & quality observed at', value: comp.observed_at },
      { label: 'Orchestration observed at', value: orch.observed_at },
      { label: 'Overall readiness', value: READINESS_STATUS_LABELS[r.status] },
      { label: 'Database', value: DATABASE_STATE_LABELS[r.checks.database] },
      { label: 'Publication check', value: `${PUBLICATION_CHECK_LABELS[r.checks.publication]} (${EPISTEMIC_LABELS[pubCheckEpistemic]})` },
      {
        label: 'Observed dataset version',
        value: pub.dataset_version ?? (pub.reason ? PUBLICATION_REASON_LABELS[pub.reason] : 'Unavailable'),
      },
      { label: 'Observed published at', value: pub.published_at ?? 'Unavailable' },
      { label: 'Catalog', value: OPTIONAL_COMPONENT_LABELS[comp.catalog] },
      { label: 'Quality inventory', value: OPTIONAL_COMPONENT_LABELS[comp.quality_inventory] },
      { label: 'Forecasting Lab', value: LAB_STATE_LABELS[comp.forecasting_lab] },
      { label: 'AI Copilot', value: COPILOT_STATE_LABELS[comp.copilot] },
      {
        label: 'Quality status',
        value: `${OPERATIONS_AVAILABILITY_LABELS[qual.availability]} (${EPISTEMIC_LABELS[qualEpistemic]})`,
      },
      {
        label: 'Orchestration ledger',
        value: `${LEDGER_STATE_LABELS[orch.state]} (${EPISTEMIC_LABELS[orchEpistemic]})`,
      },
      ...(orch.window
        ? [
            {
              label: 'Recent window',
              value: `${formatInt(orch.window.runs)} / ${formatInt(orch.window.max_runs)} runs${orch.window.truncated ? ' (truncated)' : ''}`,
            },
          ]
        : []),
      ...provenanceFacts(provenance),
    ],
    raw,
    provenance,
  }

  const items: Record<string, EvidenceItem> = {}

  items.readiness = {
    id: 'readiness',
    kind: 'Service readiness',
    title: 'Readiness and database checks',
    value: READINESS_STATUS_LABELS[r.status],
    summary: describeReadiness(r),
    why: `${data.evidence_legend.observed} Readiness requires database ok and an observed publication; unavailable optional components (catalog or quality inventory) degrade readiness without making the service not ready.`,
    facts: [
      { label: 'Epistemic state', value: EPISTEMIC_LABELS[r.evidence] },
      { label: 'Observed at', value: r.observed_at },
      { label: 'Overall status', value: READINESS_STATUS_LABELS[r.status] },
      { label: 'Database probe', value: DATABASE_STATE_LABELS[r.checks.database] },
      { label: 'Publication check', value: `${PUBLICATION_CHECK_LABELS[r.checks.publication]} (${EPISTEMIC_LABELS[pubCheckEpistemic]})` },
      { label: 'Optional: Catalog', value: OPTIONAL_COMPONENT_LABELS[r.optional.catalog] },
      { label: 'Optional: Quality inventory', value: OPTIONAL_COMPONENT_LABELS[r.optional.quality_inventory] },
      ...provenanceFacts(provenance),
    ],
    raw,
    provenance,
  }

  items.publication = {
    id: 'publication',
    kind: 'Publication identity',
    title: 'Observed publication identity',
    value: pub.evidence === 'observed' ? ATTRIBUTION_LABELS[cp.attribution] : EPISTEMIC_LABELS[pubEpistemic],
    summary:
      pub.evidence === 'observed'
        ? `Observed publication ${pub.dataset_version} published at ${pub.published_at}. ${describeAttribution(cp, pub)}`
        : `${pub.note} ${describeAttribution(cp, pub)}`,
    why: `${pub.note} Historical dataset coverage dates are never an operational staleness signal.`,
    facts: [
      { label: 'Epistemic state', value: EPISTEMIC_LABELS[pubEpistemic] },
      { label: 'Observed at', value: pub.observed_at },
      ...(pub.evidence === 'observed'
        ? [
            { label: 'Dataset version', value: pub.dataset_version! },
            { label: 'Source', value: formatDatasetSource(pub.source!) },
            { label: 'Published at', value: pub.published_at! },
            { label: 'Published age', value: formatPublishedAge(pub.published_age_seconds) },
            {
              label: 'Historical coverage',
              value: `${pub.coverage!.start_date} to ${pub.coverage!.end_date} (historical dataset, not staleness)`,
            },
          ]
        : [
            {
              label: 'Unavailability reason',
              value: pub.reason ? `${PUBLICATION_REASON_LABELS[pub.reason]} (${pub.reason})` : 'Unavailable',
            },
          ]),
      { label: 'Publication attribution', value: ATTRIBUTION_LABELS[cp.attribution] },
      ...(cp.run_id !== null ? [{ label: 'Attributed run ID', value: `#${formatInt(cp.run_id)}` }] : []),
      ...provenanceFacts(provenance),
    ],
    raw,
    provenance,
  }

  // Six contract-supported subsystems
  items['component:database'] = {
    id: 'component:database',
    kind: 'Core readiness subsystem',
    title: 'Database',
    value: DATABASE_STATE_LABELS[r.checks.database],
    summary:
      r.checks.database === 'ok'
        ? 'Read-only PostgreSQL database probe succeeded during the light readiness check.'
        : 'Read-only PostgreSQL database probe failed; publication identity cannot be established.',
    why: 'Measured through the restricted read-only database role on the 5 s light probe cache.',
    facts: [
      { label: 'Subsystem role', value: 'Core readiness check' },
      { label: 'State', value: DATABASE_STATE_LABELS[r.checks.database] },
      { label: 'Epistemic state', value: 'Observed' },
      { label: 'Observed at', value: r.observed_at },
      ...provenanceFacts(provenance),
    ],
    raw,
    provenance,
  }

  items['component:publication'] = {
    id: 'component:publication',
    kind: 'Core readiness subsystem',
    title: 'Published dataset',
    value: PUBLICATION_CHECK_LABELS[r.checks.publication],
    summary:
      r.checks.publication === 'observed'
        ? `Published dataset ${pub.dataset_version} was observed at ${pub.observed_at}.`
        : r.checks.publication === 'missing'
          ? 'Database probe succeeded, but no published dataset row exists.'
          : 'Published dataset state is unknown because the database probe failed.',
    why: 'Evaluated together with the database probe on the 5 s light probe cache; unavailable or unknown is never treated as healthy.',
    facts: [
      { label: 'Subsystem role', value: 'Core readiness check' },
      { label: 'Check state', value: PUBLICATION_CHECK_LABELS[r.checks.publication] },
      { label: 'Epistemic state', value: EPISTEMIC_LABELS[pubCheckEpistemic] },
      { label: 'Observed at', value: pub.observed_at },
      { label: 'Dataset version', value: pub.dataset_version ?? 'Unavailable' },
      { label: 'Published at', value: pub.published_at ?? 'Unavailable' },
      ...provenanceFacts(provenance),
    ],
    raw,
    provenance,
  }

  items['component:catalog'] = {
    id: 'component:catalog',
    kind: 'Optional readiness subsystem',
    title: 'Data Catalog',
    value: OPTIONAL_COMPONENT_LABELS[comp.catalog],
    summary:
      comp.catalog === 'loaded'
        ? 'Catalog metadata artifact is loaded and available to serve catalog endpoints.'
        : 'Catalog metadata artifact is unavailable; overall readiness degrades while core analytics remain readable.',
    why: 'Read from application state (app.state.catalog) and mirrored in readiness.optional.catalog; components.observed_at reflects the accompanying heavy evidence cache timestamp.',
    facts: [
      { label: 'Subsystem role', value: 'Optional readiness component' },
      { label: 'State', value: OPTIONAL_COMPONENT_LABELS[comp.catalog] },
      { label: 'Epistemic state', value: comp.catalog === 'loaded' ? 'Observed' : 'Unavailable' },
      { label: 'Observed at', value: comp.observed_at },
      ...provenanceFacts(provenance),
    ],
    raw,
    provenance,
  }

  items['component:quality_inventory'] = {
    id: 'component:quality_inventory',
    kind: 'Optional readiness subsystem',
    title: 'Quality inventory',
    value: OPTIONAL_COMPONENT_LABELS[comp.quality_inventory],
    summary:
      comp.quality_inventory === 'loaded'
        ? 'Quality check inventory is loaded and available to evaluate declared checks.'
        : 'Quality check inventory is unavailable; readiness degrades and quality check counts are withheld.',
    why: 'Read from application state (app.state.quality_inventory) and mirrored in readiness.optional.quality_inventory; components.observed_at reflects the accompanying heavy evidence cache timestamp.',
    facts: [
      { label: 'Subsystem role', value: 'Optional readiness component' },
      { label: 'State', value: OPTIONAL_COMPONENT_LABELS[comp.quality_inventory] },
      { label: 'Epistemic state', value: comp.quality_inventory === 'loaded' ? 'Observed' : 'Unavailable' },
      { label: 'Observed at', value: comp.observed_at },
      ...provenanceFacts(provenance),
    ],
    raw,
    provenance,
  }

  items['component:forecasting_lab'] = {
    id: 'component:forecasting_lab',
    kind: 'Auxiliary subsystem',
    title: 'Forecasting Lab',
    value: LAB_STATE_LABELS[comp.forecasting_lab],
    summary: describeLabState(comp.forecasting_lab),
    why: 'Evaluated from the heavy evidence cache (ops.heavy) against the observed light publication snapshot; stale, missing, invalid, and unobservable states are never collapsed into healthy.',
    facts: [
      { label: 'Subsystem role', value: 'Auxiliary analytical artifact' },
      { label: 'State', value: `${LAB_STATE_LABELS[comp.forecasting_lab]} (${comp.forecasting_lab})` },
      { label: 'Epistemic state', value: comp.forecasting_lab === 'unobservable' ? 'Unavailable' : 'Observed' },
      { label: 'Observed at', value: comp.observed_at },
      ...provenanceFacts(provenance),
    ],
    raw,
    provenance,
  }

  items['component:copilot'] = {
    id: 'component:copilot',
    kind: 'Auxiliary subsystem',
    title: 'AI Copilot',
    value: COPILOT_STATE_LABELS[comp.copilot],
    summary: describeCopilotState(comp.copilot),
    why: 'Read from application state (app.state.copilot_executor presence only); configured is not proof of working health or a connected frontend Copilot, and not_activated is neither degraded nor failed. components.observed_at reflects the accompanying heavy evidence cache timestamp.',
    facts: [
      { label: 'Subsystem role', value: 'Auxiliary feature state' },
      { label: 'State', value: `${COPILOT_STATE_LABELS[comp.copilot]} (${comp.copilot})` },
      { label: 'Epistemic state', value: 'Observed' },
      { label: 'Observed at', value: comp.observed_at },
      ...provenanceFacts(provenance),
    ],
    raw,
    provenance,
  }

  const qualFacts: { label: string; value: string }[] = [
    { label: 'Epistemic state', value: EPISTEMIC_LABELS[qualEpistemic] },
    { label: 'Availability', value: `${OPERATIONS_AVAILABILITY_LABELS[qual.availability]} (${qual.availability})` },
    { label: 'Observed at', value: qual.observed_at },
    { label: 'Matched dataset version', value: qual.dataset_version ?? 'Withheld / unavailable' },
  ]
  if (qual.declared !== null && qual.by_status !== null && qual.coverage !== null) {
    qualFacts.push(
      { label: 'Coverage (executed / declared)', value: `${formatInt(qual.coverage.executed)} / ${formatInt(qual.coverage.declared)}` },
      {
        label: 'Checks by status',
        value: OPERATIONS_CHECK_STATUSES.map((s) => `${STATUS_LABELS[s]} ${formatInt(qual.by_status![s])}`).join(', '),
      },
    )
  } else {
    qualFacts.push({ label: 'Check counts', value: 'Withheld' })
  }
  qualFacts.push(...provenanceFacts(provenance))

  items.quality = {
    id: 'quality',
    kind: 'Quality status',
    title: 'Quality checks summary',
    value:
      qual.coverage !== null
        ? `${formatInt(qual.coverage.executed)} / ${formatInt(qual.coverage.declared)} executed`
        : OPERATIONS_AVAILABILITY_LABELS[qual.availability],
    summary: describeQualityAvailability(qual.availability),
    why: `${qual.note} Retained evidence describes that build record only and does not alone certify the full publication gate; unavailable and not-executed checks are never counted as passing.`,
    facts: qualFacts,
    raw,
    provenance,
  }

  const orchFacts: { label: string; value: string }[] = [
    { label: 'Epistemic state', value: EPISTEMIC_LABELS[orchEpistemic] },
    { label: 'Ledger state', value: LEDGER_STATE_LABELS[orch.state] },
    ...(orch.reason !== null
      ? [{ label: 'Ledger reason', value: `${LEDGER_REASON_LABELS[orch.reason]} (${orch.reason})` }]
      : []),
    { label: 'Observed at', value: orch.observed_at },
  ]
  if (orch.window && orch.totals) {
    orchFacts.push(
      {
        label: 'Window scope',
        value: `recent_window (${formatInt(orch.window.runs)} of max ${formatInt(orch.window.max_runs)}${orch.window.truncated ? ', truncated' : ''})`,
      },
      {
        label: 'Window totals',
        value: `Running ${formatInt(orch.totals.running)}, Succeeded ${formatInt(orch.totals.succeeded)}, Failed ${formatInt(orch.totals.failed)}, Cancelled ${formatInt(orch.totals.cancelled)}, Interrupted ${formatInt(orch.totals.interrupted)}`,
      },
      { label: 'Recovered in window', value: formatInt(orch.totals.recovered) },
      {
        label: 'Last success in window',
        value: orch.last_success_in_window_finished_at ?? 'None in recent window',
      },
    )
  }
  if (orch.active_run) {
    const ar = orch.active_run
    orchFacts.push(
      { label: 'Active run', value: `#${formatInt(ar.run_id)} (${formatDatasetSource(ar.source)})` },
      { label: 'Active supervision', value: SUPERVISION_LABELS[ar.supervision] },
      {
        label: 'Active awaiting recovery',
        value: formatAwaitingRecovery(ar.state, ar.supervision, ar.awaiting_recovery),
      },
      { label: 'Active epistemic state', value: EPISTEMIC_LABELS[activeRunSupervisionEpistemicState(ar)] },
      { label: 'Active elapsed', value: formatDurationWithExact(ar.elapsed_seconds, 'Unavailable') },
      ...(ar.cancel_requested_at !== null
        ? [{ label: 'Active cancel requested at', value: ar.cancel_requested_at }]
        : []),
    )
  }
  orchFacts.push(
    { label: 'Publication attribution', value: ATTRIBUTION_LABELS[cp.attribution] },
    ...(cp.run_id !== null ? [{ label: 'Attributed run', value: `#${formatInt(cp.run_id)}` }] : []),
    ...provenanceFacts(provenance),
  )

  items.orchestration = {
    id: 'orchestration',
    kind: 'Pipeline monitoring',
    title: 'Bounded orchestration summary',
    value:
      orch.window !== null
        ? `${formatInt(orch.window.runs)} / ${formatInt(orch.window.max_runs)} in window`
        : LEDGER_STATE_LABELS[orch.state],
    summary:
      orch.evidence === 'observed' && orch.window
        ? `Pipeline ledger reports ${formatInt(orch.window.runs)} ${orch.window.runs === 1 ? 'run' : 'runs'} in the recent window (max ${OPERATIONS_WINDOW_MAX_RUNS}). ${describeAttribution(cp, pub)}`
        : describeLedgerUnavailability(orch.state, orch.reason),
    why: 'Bounded recent-window totals only; carries no lifetime totals and never infers ongoing liveness beyond the recorded supervision lock check.',
    facts: orchFacts,
    raw,
    provenance,
  }

  return { scope: scopeItem, items }
}
