import { ApiError } from '../api/errors'
import {
  OPERATIONS_HEALTH_PATH,
  OPERATIONS_PIPELINE_PATH,
  OPERATIONS_WINDOW_MAX_RUNS,
  type OperationsActiveRun,
  type OperationsAttempt,
  type OperationsCheckStatusCounts,
  type OperationsChecksStatus,
  type OperationsComponents,
  type OperationsDbtEvidence,
  type OperationsEvidenceLegend,
  type OperationsHealth,
  type OperationsOrchestrationDetail,
  type OperationsOrchestrationSummary,
  type OperationsPipeline,
  type OperationsPublication,
  type OperationsReadiness,
  type OperationsRun,
  type OperationsTransport,
} from '../api/operations-types'

// FIXTURE PROVENANCE.
// All payloads in this module are deterministic SYNTHETIC fixtures derived from the runtime-accepted DP-06E
// backend contract at commit `669445644de19d8bbc34903a796e0478248ede40` (`docs/DP06E_OPERATIONS_API.md`,
// `backend/operations_http.py`, `backend/observability.py`, `backend/pipeline_monitor.py`, and
// `contracts/openapi.yaml`). No live API process, PostgreSQL instance, dbt run, or Olist execution was read.
export const OPERATIONS_FIXTURE = {
  kind: 'synthetic_fixture_only',
  backend_contract_commit: '669445644de19d8bbc34903a796e0478248ede40',
  contract_sources: [
    'docs/DP06E_OPERATIONS_API.md',
    'backend/operations_http.py',
    'backend/observability.py',
    'backend/pipeline_monitor.py',
    'contracts/openapi.yaml',
  ],
  endpoints: [OPERATIONS_HEALTH_PATH, OPERATIONS_PIPELINE_PATH],
  live_warehouse_read: false,
  execution_evidence: 'synthetic_fixture_only',
  note: 'Deterministic synthetic fixtures for DP-UX.10 offline development and contract tests; never real runtime or Olist execution evidence.',
} as const

export const OPERATIONS_EVIDENCE_LEGEND: OperationsEvidenceLegend = {
  observed:
    "Measured by the API service through the restricted read-only role and cached briefly; see each section's observed_at.",
  historical:
    'Recorded when the current publication was built; describes that build only, not current service state.',
  unavailable: 'Could not be established; never read as healthy or as failed.',
}

const PUBLICATION_NOTE =
  'Age is informational. Business coverage dates describe the historical dataset and are never a staleness signal.'
const PUBLICATION_UNAVAILABLE_NOTE = 'No published dataset identity was observed; never read as healthy or as failed.'
const CHECKS_NOTE = 'Counts merge the retained execution record with current structural observations.'
const DBT_HISTORY_NOTE =
  'unavailable: this section reads only the dbt evidence retained for the current publication; durable orchestration history, when installed, is reported under orchestration.'
const ORCHESTRATION_NOTE =
  'Durable orchestration history from the pipeline ledger, limited to a recent window. It is not the dbt evidence reported under dbt_evidence, and it carries no lifetime totals.'

// Synthetic dataset versions and microsecond-precision timestamps.
// Separate cache timestamps reflect backend TTLs (5 s light, 30 s heavy, 5 s orchestration).
const VERSION_A = `synthetic-${'a'.repeat(64)}-${'b'.repeat(64)}`
const VERSION_B = `synthetic-${'c'.repeat(64)}-${'d'.repeat(64)}`
const VERSION_SYNTHETIC_OLIST_LABEL = `olist-${'0'.repeat(64)}-${'1'.repeat(64)}`

const T_LIGHT = '2026-05-01T12:00:10.123456Z'
const T_HEAVY = '2026-05-01T11:59:45.654321Z'
const T_ORCH = '2026-05-01T12:00:08.000500Z'
const T_GEN_HEALTH = '2026-05-01T12:00:10.200000Z'
const T_GEN_PIPELINE = '2026-05-01T12:00:11.400000Z'

const PUBLISHED_A = '2026-05-01T11:55:00.123456Z'
const PUBLISHED_A_PLUS_1US = '2026-05-01T11:55:00.123457Z'
const DBT_STARTED_A = '2026-05-01T11:49:00.123456Z'

export const OPERATIONS_DATA_SCENARIOS = [
  'healthy',
  'degraded',
  'not_ready_missing_publication',
  'not_ready_db_failed',
  'publication_unobserved_probe_null',
  'active_run_held',
  'active_run_awaiting_recovery',
  'active_run_young_grace',
  'active_run_unknown_supervision',
  'window_truncated_outside_window',
  'publication_changed',
  'ledger_empty',
  'ledger_not_installed',
  'ledger_incompatible',
  'ledger_unavailable_timeout',
  'ledger_unavailable_denied',
  'ledger_unavailable_read_failed',
  'split_responses_drifted',
] as const

export const OPERATIONS_ERROR_SCENARIOS = [
  'disabled',
  'validation_error',
  'method_not_allowed',
  'internal_error',
] as const

export const OPERATIONS_SCENARIOS = [
  ...OPERATIONS_DATA_SCENARIOS,
  ...OPERATIONS_ERROR_SCENARIOS,
  'slow',
] as const

export type OperationsDataScenario = (typeof OPERATIONS_DATA_SCENARIOS)[number]
export type OperationsErrorScenario = (typeof OPERATIONS_ERROR_SCENARIOS)[number]
export type OperationsScenario = (typeof OPERATIONS_SCENARIOS)[number]

const rid = 'demo-operations-01'

const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'))
    if (ms <= 0) return resolve()
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        reject(new DOMException('Aborted', 'AbortError'))
      },
      { once: true },
    )
  })

function observedPublication(
  overrides: Partial<OperationsPublication> = {},
): OperationsPublication {
  return {
    evidence: 'observed',
    observed_at: T_LIGHT,
    dataset_version: VERSION_A,
    source: 'synthetic',
    published_at: PUBLISHED_A,
    published_age_seconds: 310,
    coverage: { start_date: '2018-01-01', end_date: '2018-01-10' },
    reason: null,
    note: PUBLICATION_NOTE,
    ...overrides,
  }
}

function unavailablePublication(
  reason: 'missing' | 'unknown' | 'unobserved',
  observed_at = T_LIGHT,
): OperationsPublication {
  return {
    evidence: 'unavailable',
    observed_at,
    dataset_version: null,
    source: null,
    published_at: null,
    published_age_seconds: null,
    coverage: null,
    reason,
    note: PUBLICATION_UNAVAILABLE_NOTE,
  }
}

function checksSummary(
  availability: OperationsChecksStatus['availability'],
  dataset_version: string | null,
  by_status: OperationsCheckStatusCounts | null,
  observed_at = T_HEAVY,
): OperationsChecksStatus {
  if (by_status === null) {
    return {
      evidence: availability === 'retained' ? 'historical' : 'unavailable',
      observed_at,
      availability,
      dataset_version,
      declared: null,
      by_status: null,
      coverage: null,
      note: CHECKS_NOTE,
    }
  }
  const declared =
    by_status.passed +
    by_status.failed +
    by_status.errored +
    by_status.skipped +
    by_status.not_executed +
    by_status.unavailable
  const executed = by_status.passed + by_status.failed + by_status.errored
  return {
    evidence: availability === 'retained' ? 'historical' : 'unavailable',
    observed_at,
    availability,
    dataset_version,
    declared,
    by_status,
    coverage: { executed, declared },
    note: CHECKS_NOTE,
  }
}

function retainedDbtEvidence(
  dataset_version = VERSION_A,
  overrides: Partial<NonNullable<OperationsDbtEvidence['last_run']>> = {},
  observed_at = T_HEAVY,
): OperationsDbtEvidence {
  return {
    evidence: 'historical',
    observed_at,
    availability: 'retained',
    dataset_version,
    last_run: {
      started_at: DBT_STARTED_A,
      recorded_at: PUBLISHED_A,
      duration_seconds: 360.0,
      models: { success: 22, error: 0, skipped: 0, not_executed: 0 },
      completeness: 'complete',
      ...overrides,
    },
    reason: null,
    history: DBT_HISTORY_NOTE,
  }
}

function unavailableDbtEvidence(
  availability: OperationsDbtEvidence['availability'],
  dataset_version: string | null = null,
  observed_at = T_HEAVY,
): OperationsDbtEvidence {
  return {
    evidence: 'unavailable',
    observed_at,
    availability,
    dataset_version,
    last_run: null,
    reason: availability,
    history: DBT_HISTORY_NOTE,
  }
}

function activeFromRun(run: OperationsRun): OperationsActiveRun {
  return {
    run_id: run.run_id,
    source: run.source,
    state: 'running',
    started_at: run.started_at,
    elapsed_seconds: run.elapsed_seconds,
    cancel_requested_at: run.cancel_requested_at,
    supervision: run.supervision as OperationsActiveRun['supervision'],
    awaiting_recovery: run.awaiting_recovery,
  }
}

function stripOrchestrationDetail(detail: OperationsOrchestrationDetail): OperationsOrchestrationSummary {
  const { runs: _runs, note: _note, ...summary } = detail
  void _runs
  void _note
  return summary
}

function unavailableOrchestration(
  state: 'not_installed' | 'incompatible' | 'unavailable',
  reason: OperationsOrchestrationDetail['reason'] = null,
  observed_at = T_ORCH,
): OperationsOrchestrationDetail {
  return {
    evidence: 'unavailable',
    state,
    reason,
    observed_at,
    window: null,
    totals: null,
    last_success_in_window_finished_at: null,
    current_publication: {
      attribution: 'unobserved',
      run_id: null,
      dataset_version: null,
      published_at: null,
    },
    active_run: null,
    runs: [],
    note: ORCHESTRATION_NOTE,
  }
}

function singleSucceededRun(
  run_id = 1,
  is_current: boolean | null = true,
  dataset_version = VERSION_A,
  published_at = PUBLISHED_A,
): OperationsRun {
  const attempts: OperationsAttempt[] = [
    {
      stage: 'ingest',
      attempt: 1,
      state: 'succeeded',
      result: 'loaded',
      error_class: null,
      started_at: DBT_STARTED_A,
      finished_at: '2026-05-01T11:50:00.123456Z',
      duration_seconds: 60.0,
    },
    {
      stage: 'publish',
      attempt: 1,
      state: 'succeeded',
      result: 'published',
      error_class: null,
      started_at: '2026-05-01T11:50:00.123456Z',
      finished_at: published_at,
      duration_seconds: 300.0,
    },
  ]
  return {
    run_id,
    source: 'synthetic',
    state: 'succeeded',
    outcome: 'published',
    error_class: null,
    recovered: false,
    cancel_requested_at: null,
    started_at: DBT_STARTED_A,
    finished_at: published_at,
    duration_seconds: 360.0,
    elapsed_seconds: null,
    supervision: 'not_applicable',
    awaiting_recovery: false,
    publication: {
      dataset_version,
      published_at,
      publish_attempt: 1,
      is_current,
    },
    attempts,
  }
}

function attributedOrchestration(
  run = singleSucceededRun(1, true),
  observed_at = T_ORCH,
): OperationsOrchestrationDetail {
  return {
    evidence: 'observed',
    state: 'observed',
    reason: null,
    observed_at,
    window: { max_runs: OPERATIONS_WINDOW_MAX_RUNS, runs: 1, truncated: false },
    totals: {
      scope: 'recent_window',
      running: 0,
      succeeded: 1,
      failed: 0,
      cancelled: 0,
      interrupted: 0,
      recovered: 0,
    },
    last_success_in_window_finished_at: run.finished_at,
    current_publication: {
      attribution: 'attributed',
      run_id: run.run_id,
      dataset_version: run.publication!.dataset_version,
      published_at: run.publication!.published_at,
    },
    active_run: null,
    runs: [run],
    note: ORCHESTRATION_NOTE,
  }
}

function multiStateRunsWithActive(
  activeOverrides: Partial<OperationsRun>,
): OperationsOrchestrationDetail {
  const activeRun: OperationsRun = {
    run_id: 6,
    source: 'synthetic',
    state: 'running',
    outcome: null,
    error_class: null,
    recovered: false,
    cancel_requested_at: '2026-05-01T12:00:02.000000Z',
    started_at: '2026-05-01T11:59:00.000000Z',
    finished_at: null,
    duration_seconds: null,
    elapsed_seconds: 68.0,
    supervision: 'held',
    awaiting_recovery: false,
    publication: null,
    attempts: [
      {
        stage: 'ingest',
        attempt: 1,
        state: 'succeeded',
        result: 'already_loaded',
        error_class: null,
        started_at: '2026-05-01T11:59:01.000000Z',
        finished_at: '2026-05-01T11:59:11.000000Z',
        duration_seconds: 10.0,
      },
      {
        stage: 'publish',
        attempt: 1,
        state: 'running',
        result: null,
        error_class: null,
        started_at: '2026-05-01T11:59:12.000000Z',
        finished_at: null,
        duration_seconds: null,
      },
    ],
    ...activeOverrides,
  }

  const alreadyCurrentRun: OperationsRun = {
    run_id: 5,
    source: 'synthetic',
    state: 'succeeded',
    outcome: 'already_current',
    error_class: null,
    recovered: false,
    cancel_requested_at: null,
    started_at: '2026-05-01T11:56:00.000000Z',
    finished_at: '2026-05-01T11:56:12.500000Z',
    duration_seconds: 12.5,
    elapsed_seconds: null,
    supervision: 'not_applicable',
    awaiting_recovery: false,
    publication: null,
    attempts: [
      {
        stage: 'ingest',
        attempt: 1,
        state: 'succeeded',
        result: 'already_loaded',
        error_class: null,
        started_at: '2026-05-01T11:56:01.000000Z',
        finished_at: '2026-05-01T11:56:05.000000Z',
        duration_seconds: 4.0,
      },
      {
        stage: 'publish',
        attempt: 1,
        state: 'succeeded',
        result: 'already_current',
        error_class: null,
        started_at: '2026-05-01T11:56:05.500000Z',
        finished_at: '2026-05-01T11:56:12.500000Z',
        duration_seconds: 7.0,
      },
    ],
  }

  const interruptedRun: OperationsRun = {
    run_id: 4,
    source: 'synthetic',
    state: 'interrupted',
    outcome: null,
    error_class: 'orchestrator_lost',
    recovered: true,
    cancel_requested_at: null,
    started_at: '2026-05-01T11:40:00.000000Z',
    finished_at: '2026-05-01T11:45:00.000000Z',
    duration_seconds: 300.0,
    elapsed_seconds: null,
    supervision: 'not_applicable',
    awaiting_recovery: false,
    publication: null,
    attempts: [
      {
        stage: 'ingest',
        attempt: 1,
        state: 'interrupted',
        result: null,
        error_class: 'supervision_lost',
        started_at: '2026-05-01T11:40:01.000000Z',
        finished_at: '2026-05-01T11:45:00.000000Z',
        duration_seconds: 299.0,
      },
    ],
  }

  const cancelledRun: OperationsRun = {
    run_id: 3,
    source: 'olist',
    state: 'cancelled',
    outcome: null,
    error_class: null,
    recovered: false,
    cancel_requested_at: '2026-05-01T11:30:10.000000Z',
    started_at: '2026-05-01T11:30:00.000000Z',
    finished_at: '2026-05-01T11:30:15.000000Z',
    duration_seconds: 15.0,
    elapsed_seconds: null,
    supervision: 'not_applicable',
    awaiting_recovery: false,
    publication: null,
    attempts: [
      {
        stage: 'ingest',
        attempt: 1,
        state: 'cancelled',
        result: null,
        error_class: 'killed',
        started_at: '2026-05-01T11:30:01.000000Z',
        finished_at: '2026-05-01T11:30:15.000000Z',
        duration_seconds: 14.0,
      },
    ],
  }

  const failedRun: OperationsRun = {
    run_id: 2,
    source: 'synthetic',
    state: 'failed',
    outcome: null,
    error_class: 'dbt_exit_1',
    recovered: false,
    cancel_requested_at: null,
    started_at: '2026-05-01T11:10:00.000000Z',
    finished_at: '2026-05-01T11:14:00.000000Z',
    duration_seconds: 240.0,
    elapsed_seconds: null,
    supervision: 'not_applicable',
    awaiting_recovery: false,
    publication: null,
    attempts: [
      {
        stage: 'ingest',
        attempt: 1,
        state: 'timed_out',
        result: null,
        error_class: 'timeout',
        started_at: '2026-05-01T11:10:01.000000Z',
        finished_at: '2026-05-01T11:11:01.000000Z',
        duration_seconds: 60.0,
      },
      {
        stage: 'ingest',
        attempt: 2,
        state: 'succeeded',
        result: 'loaded',
        error_class: null,
        started_at: '2026-05-01T11:11:10.000000Z',
        finished_at: '2026-05-01T11:12:00.000000Z',
        duration_seconds: 50.0,
      },
      {
        stage: 'publish',
        attempt: 1,
        state: 'failed',
        result: null,
        error_class: 'dbt_exit_1',
        started_at: '2026-05-01T11:12:05.000000Z',
        finished_at: '2026-05-01T11:14:00.000000Z',
        duration_seconds: 115.0,
      },
    ],
  }

  const ownerRun = singleSucceededRun(1, true)
  const runs = [activeRun, alreadyCurrentRun, interruptedRun, cancelledRun, failedRun, ownerRun]

  return {
    evidence: 'observed',
    state: 'observed',
    reason: null,
    observed_at: T_ORCH,
    window: { max_runs: OPERATIONS_WINDOW_MAX_RUNS, runs: runs.length, truncated: false },
    totals: {
      scope: 'recent_window',
      running: 1,
      succeeded: 2,
      failed: 1,
      cancelled: 1,
      interrupted: 1,
      recovered: 1,
    },
    last_success_in_window_finished_at: alreadyCurrentRun.finished_at,
    current_publication: {
      attribution: 'attributed',
      run_id: ownerRun.run_id,
      dataset_version: VERSION_A,
      published_at: PUBLISHED_A,
    },
    active_run: activeFromRun(activeRun),
    runs,
    note: ORCHESTRATION_NOTE,
  }
}

function truncatedWindowOrchestration(): OperationsOrchestrationDetail {
  // 50-run truncated window returning exactly 10 newest runs; published dataset predates the 50-run window.
  const runs: OperationsRun[] = Array.from({ length: 10 }, (_, idx) => {
    const runId = 60 - idx
    const isSucceeded = idx % 2 === 0
    const started = `2026-05-01T10:${String(50 - idx * 4).padStart(2, '0')}:00.000000Z`
    const finished = `2026-05-01T10:${String(51 - idx * 4).padStart(2, '0')}:30.000000Z`
    return {
      run_id: runId,
      source: 'synthetic',
      state: isSucceeded ? 'succeeded' : 'failed',
      outcome: isSucceeded ? 'already_current' : null,
      error_class: isSucceeded ? null : 'lock_busy',
      recovered: false,
      cancel_requested_at: null,
      started_at: started,
      finished_at: finished,
      duration_seconds: 90.0,
      elapsed_seconds: null,
      supervision: 'not_applicable',
      awaiting_recovery: false,
      publication: null,
      attempts: [
        {
          stage: 'ingest',
          attempt: 1,
          state: isSucceeded ? 'succeeded' : 'failed',
          result: isSucceeded ? 'already_loaded' : null,
          error_class: isSucceeded ? null : 'lock_busy',
          started_at: started,
          finished_at: finished,
          duration_seconds: 90.0,
        },
      ],
    }
  })

  return {
    evidence: 'observed',
    state: 'observed',
    reason: null,
    observed_at: T_ORCH,
    window: { max_runs: OPERATIONS_WINDOW_MAX_RUNS, runs: OPERATIONS_WINDOW_MAX_RUNS, truncated: true },
    totals: {
      scope: 'recent_window',
      running: 0,
      succeeded: 25,
      failed: 20,
      cancelled: 3,
      interrupted: 2,
      recovered: 2,
    },
    last_success_in_window_finished_at: runs[0].finished_at,
    current_publication: {
      attribution: 'outside_window',
      run_id: null,
      dataset_version: VERSION_SYNTHETIC_OLIST_LABEL,
      published_at: PUBLISHED_A,
    },
    active_run: null,
    runs,
    note: ORCHESTRATION_NOTE,
  }
}

interface ScenarioBundle {
  health: OperationsHealth
  pipeline: OperationsPipeline
}

function buildBundle(scenario: OperationsDataScenario): ScenarioBundle {
  const ready: OperationsReadiness = {
    evidence: 'observed',
    observed_at: T_LIGHT,
    status: 'ready',
    checks: { database: 'ok', publication: 'observed' },
    optional: { catalog: 'loaded', quality_inventory: 'loaded' },
  }
  const components: OperationsComponents = {
    observed_at: T_HEAVY,
    catalog: 'loaded',
    quality_inventory: 'loaded',
    forecasting_lab: 'available',
    copilot: 'not_activated',
  }
  const allPassed: OperationsCheckStatusCounts = {
    passed: 59,
    failed: 0,
    errored: 0,
    skipped: 0,
    not_executed: 0,
    unavailable: 0,
  }
  const pub = observedPublication()
  const orch = attributedOrchestration()

  const make = (parts: {
    readiness?: OperationsReadiness
    publication?: OperationsPublication
    pipelinePublication?: OperationsPublication
    components?: OperationsComponents
    quality?: OperationsChecksStatus
    dbt_evidence?: OperationsDbtEvidence
    orchestration?: OperationsOrchestrationDetail
    pipelineOrchestration?: OperationsOrchestrationDetail
  }): ScenarioBundle => {
    const hPub = parts.publication ?? pub
    const pPub = parts.pipelinePublication ?? hPub
    const hOrch = parts.orchestration ?? orch
    const pOrch = parts.pipelineOrchestration ?? hOrch
    return {
      health: {
        generated_at: T_GEN_HEALTH,
        evidence_legend: { ...OPERATIONS_EVIDENCE_LEGEND },
        readiness: parts.readiness ?? ready,
        publication: hPub,
        components: parts.components ?? components,
        quality: parts.quality ?? checksSummary('retained', hPub.dataset_version, allPassed),
        orchestration: stripOrchestrationDetail(hOrch),
      },
      pipeline: {
        generated_at: T_GEN_PIPELINE,
        evidence_legend: { ...OPERATIONS_EVIDENCE_LEGEND },
        publication: pPub,
        dbt_evidence: parts.dbt_evidence ?? retainedDbtEvidence(pPub.dataset_version ?? VERSION_A),
        orchestration: pOrch,
      },
    }
  }

  switch (scenario) {
    case 'healthy':
      return make({})

    case 'degraded':
      return make({
        readiness: {
          ...ready,
          status: 'degraded',
          optional: { catalog: 'unavailable', quality_inventory: 'loaded' },
        },
        components: {
          observed_at: T_HEAVY,
          catalog: 'unavailable',
          quality_inventory: 'loaded',
          forecasting_lab: 'stale',
          copilot: 'configured',
        },
        quality: checksSummary('retained', VERSION_A, {
          passed: 54,
          failed: 2,
          errored: 1,
          skipped: 1,
          not_executed: 1,
          unavailable: 0,
        }),
        dbt_evidence: retainedDbtEvidence(VERSION_A, {
          completeness: 'partial',
          models: { success: 19, error: 1, skipped: 1, not_executed: 1 },
        }),
      })

    case 'not_ready_missing_publication': {
      const missingPub = unavailablePublication('missing')
      const noPubRun = singleSucceededRun(1, false)
      return make({
        readiness: {
          ...ready,
          status: 'not_ready',
          checks: { database: 'ok', publication: 'missing' },
        },
        publication: missingPub,
        components: { ...components, forecasting_lab: 'missing' },
        quality: checksSummary('unobserved', null, null),
        dbt_evidence: unavailableDbtEvidence('unobserved', null),
        orchestration: {
          ...attributedOrchestration(noPubRun),
          current_publication: {
            attribution: 'no_publication',
            run_id: null,
            dataset_version: null,
            published_at: null,
          },
        },
      })
    }

    case 'not_ready_db_failed':
      return make({
        readiness: {
          ...ready,
          status: 'not_ready',
          checks: { database: 'failed', publication: 'unknown' },
        },
        publication: unavailablePublication('unknown'),
        components: { ...components, forecasting_lab: 'unobservable' },
        quality: checksSummary('publication_unobserved', null, null),
        dbt_evidence: unavailableDbtEvidence('publication_unobserved', null),
        orchestration: unavailableOrchestration('unavailable', 'unreachable'),
      })

    case 'publication_unobserved_probe_null': {
      const unobservedRun = singleSucceededRun(1, null)
      return make({
        readiness: {
          ...ready,
          status: 'not_ready',
          checks: { database: 'failed', publication: 'unknown' },
        },
        publication: unavailablePublication('unobserved'),
        components: { ...components, forecasting_lab: 'unobservable' },
        quality: checksSummary('publication_unobserved', null, null),
        dbt_evidence: unavailableDbtEvidence('publication_unobserved', null),
        orchestration: {
          ...attributedOrchestration(unobservedRun),
          current_publication: {
            attribution: 'unobserved',
            run_id: null,
            dataset_version: null,
            published_at: null,
          },
        },
      })
    }

    case 'active_run_held':
      return make({
        orchestration: multiStateRunsWithActive({
          supervision: 'held',
          elapsed_seconds: 68.0,
          awaiting_recovery: false,
        }),
      })

    case 'active_run_awaiting_recovery':
      return make({
        orchestration: multiStateRunsWithActive({
          state: 'running',
          supervision: 'not_held',
          elapsed_seconds: 120.0,
          awaiting_recovery: true,
          cancel_requested_at: null,
        }),
      })

    case 'active_run_young_grace':
      return make({
        orchestration: multiStateRunsWithActive({
          state: 'running',
          supervision: 'not_held',
          elapsed_seconds: 12.0,
          awaiting_recovery: null,
          cancel_requested_at: null,
        }),
      })

    case 'active_run_unknown_supervision':
      return make({
        orchestration: multiStateRunsWithActive({
          state: 'running',
          supervision: 'unknown',
          elapsed_seconds: 95.0,
          awaiting_recovery: null,
          cancel_requested_at: null,
        }),
      })

    case 'window_truncated_outside_window': {
      const olistLabelPub = observedPublication({
        dataset_version: VERSION_SYNTHETIC_OLIST_LABEL,
        source: 'olist',
      })
      return make({
        publication: olistLabelPub,
        quality: checksSummary('not_retained', VERSION_SYNTHETIC_OLIST_LABEL, {
          passed: 5,
          failed: 0,
          errored: 0,
          skipped: 0,
          not_executed: 0,
          unavailable: 54,
        }),
        dbt_evidence: unavailableDbtEvidence('not_retained', VERSION_SYNTHETIC_OLIST_LABEL),
        orchestration: truncatedWindowOrchestration(),
      })
    }

    case 'publication_changed': {
      const movedPub = observedPublication({ dataset_version: VERSION_B })
      const staleRun = singleSucceededRun(1, null, VERSION_A, PUBLISHED_A)
      return make({
        publication: movedPub,
        quality: checksSummary('publication_changed', null, null),
        dbt_evidence: unavailableDbtEvidence('publication_changed', null),
        orchestration: {
          ...attributedOrchestration(staleRun),
          current_publication: {
            attribution: 'publication_changed',
            run_id: null,
            dataset_version: null,
            published_at: null,
          },
        },
      })
    }

    case 'ledger_empty':
      return make({
        quality: checksSummary('not_installed', VERSION_A, {
          passed: 5,
          failed: 0,
          errored: 0,
          skipped: 0,
          not_executed: 0,
          unavailable: 54,
        }),
        dbt_evidence: unavailableDbtEvidence('not_installed', VERSION_A),
        orchestration: {
          evidence: 'observed',
          state: 'empty',
          reason: null,
          observed_at: T_ORCH,
          window: { max_runs: OPERATIONS_WINDOW_MAX_RUNS, runs: 0, truncated: false },
          totals: {
            scope: 'recent_window',
            running: 0,
            succeeded: 0,
            failed: 0,
            cancelled: 0,
            interrupted: 0,
            recovered: 0,
          },
          last_success_in_window_finished_at: null,
          current_publication: {
            attribution: 'unattributed',
            run_id: null,
            dataset_version: VERSION_A,
            published_at: PUBLISHED_A,
          },
          active_run: null,
          runs: [],
          note: ORCHESTRATION_NOTE,
        },
      })

    case 'ledger_not_installed':
      return make({
        readiness: {
          ...ready,
          status: 'degraded',
          optional: { catalog: 'loaded', quality_inventory: 'unavailable' },
        },
        components: { ...components, quality_inventory: 'unavailable' },
        quality: checksSummary('inventory_unavailable', null, null),
        dbt_evidence: unavailableDbtEvidence('inventory_unavailable', null),
        orchestration: unavailableOrchestration('not_installed', null),
      })

    case 'ledger_incompatible':
      return make({
        components: { ...components, forecasting_lab: 'invalid' },
        quality: checksSummary('incompatible', VERSION_A, null),
        dbt_evidence: unavailableDbtEvidence('incompatible', VERSION_A),
        orchestration: unavailableOrchestration('incompatible', null),
      })

    case 'ledger_unavailable_timeout':
      return make({
        quality: checksSummary('invalid', VERSION_A, null),
        dbt_evidence: unavailableDbtEvidence('invalid', VERSION_A),
        orchestration: unavailableOrchestration('unavailable', 'timeout'),
      })

    case 'ledger_unavailable_denied':
      return make({
        quality: checksSummary('unavailable', null, null),
        dbt_evidence: unavailableDbtEvidence('unavailable', null),
        orchestration: unavailableOrchestration('unavailable', 'denied'),
      })

    case 'ledger_unavailable_read_failed':
      return make({
        quality: checksSummary('retained', VERSION_A, allPassed),
        // Retained evidence without invocation_started_at yields last_run: null and reason: 'retained'.
        dbt_evidence: unavailableDbtEvidence('retained', VERSION_A),
        orchestration: unavailableOrchestration('unavailable', 'read_failed'),
      })

    case 'split_responses_drifted': {
      // Independently timed /health and /pipeline responses observing two republications 1 microsecond apart.
      const laterLight = '2026-05-01T12:00:16.000001Z'
      const laterOrch = '2026-05-01T12:00:15.500000Z'
      const pipePub = observedPublication({
        observed_at: laterLight,
        published_at: PUBLISHED_A_PLUS_1US,
        published_age_seconds: 316,
      })
      const pipeRun = singleSucceededRun(2, true, VERSION_A, PUBLISHED_A_PLUS_1US)
      return make({
        publication: pub,
        pipelinePublication: pipePub,
        dbt_evidence: retainedDbtEvidence(VERSION_A, { recorded_at: PUBLISHED_A_PLUS_1US }, laterLight),
        orchestration: orch,
        pipelineOrchestration: attributedOrchestration(pipeRun, laterOrch),
      })
    }
  }
}

/** Synchronously constructs a cloned synthetic `/api/v1/operations/health` payload for the given scenario. */
export function buildOperationsHealthFixture(scenario: OperationsDataScenario = 'healthy'): OperationsHealth {
  return structuredClone(buildBundle(scenario).health)
}

/** Synchronously constructs a cloned synthetic `/api/v1/operations/pipeline` payload for the given scenario. */
export function buildOperationsPipelineFixture(scenario: OperationsDataScenario = 'healthy'): OperationsPipeline {
  return structuredClone(buildBundle(scenario).pipeline)
}

/**
 * Fixture Operations transport implementing `OperationsTransport` for all actual backend states across both
 * `/api/v1/operations/health` and `/api/v1/operations/pipeline`, plus Operations HTTP error envelopes.
 */
export function createMockOperationsApi(
  scenario: OperationsScenario = 'healthy',
  opts: { latency?: number } = {},
): OperationsTransport {
  const latency = scenario === 'slow' ? 2500 : (opts.latency ?? 200)

  const guard = async (signal?: AbortSignal) => {
    await wait(latency, signal)
    switch (scenario) {
      case 'disabled':
        throw new ApiError(404, 'NOT_FOUND', 'No such route.', rid)
      case 'validation_error':
        throw new ApiError(422, 'VALIDATION_ERROR', 'This route takes no query parameters.', rid)
      case 'method_not_allowed':
        throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Only GET is supported.', rid)
      case 'internal_error':
        throw new ApiError(500, 'INTERNAL_ERROR', 'An unexpected error occurred.', rid)
      default:
        break
    }
  }

  const effective: OperationsDataScenario =
    scenario === 'slow' ||
    scenario === 'disabled' ||
    scenario === 'validation_error' ||
    scenario === 'method_not_allowed' ||
    scenario === 'internal_error'
      ? 'healthy'
      : scenario

  return {
    async getHealth(signal) {
      await guard(signal)
      return buildOperationsHealthFixture(effective)
    },
    async getPipeline(signal) {
      await guard(signal)
      return buildOperationsPipelineFixture(effective)
    },
  }
}
