// Mirrors the two accepted Operations endpoints (docs/DP06E_OPERATIONS_API.md, backend/operations_http.py,
// backend/observability.py, backend/pipeline_monitor.py, and contracts/openapi.yaml at runtime-accepted backend
// commit 669445644de19d8bbc34903a796e0478248ede40, DP-06E Phase 1):
// GET /api/v1/operations/health and GET /api/v1/operations/pipeline.

import {
  QUALITY_AVAILABILITIES,
  QUALITY_COMPLETENESS,
  QUALITY_DATASET_SOURCES,
  QUALITY_EXECUTED_STATUSES,
  QUALITY_MODEL_STATUSES,
  QUALITY_STATUSES,
  type QualityCompleteness,
  type QualityDatasetSource,
  type QualityModelStatus,
  type QualityStatus,
} from './quality-types'

export const OPERATIONS_HEALTH_PATH = '/api/v1/operations/health' as const
export const OPERATIONS_PIPELINE_PATH = '/api/v1/operations/pipeline' as const
/**
 * Deadline for one Operations request, from sending it to finishing its body. An estimate, not a measured service limit: the V1
 * audit saw the backend answer in 7 to 10 seconds while its database was down, and 30 seconds is three times that worst case.
 * Healthy cold-start latency has not been measured yet (final cross-stack acceptance does that), so a healthy response slower
 * than 30 seconds would be reported as a timeout and a manual retry would be needed. Revisit this value once it is measured.
 * Nothing polls or retries automatically.
 */
export const OPERATIONS_REQUEST_DEADLINE_MS = 30_000

/** Hard recent-window cap enforced by `gold.v_pipeline_*` views and `backend/pipeline_monitor.py` (`WINDOW`). */
export const OPERATIONS_WINDOW_MAX_RUNS = 50 as const
/** Maximum runs returned in one `/api/v1/operations/pipeline` response (`backend/pipeline_monitor.py`: `RUNS`). */
export const OPERATIONS_RESPONSE_MAX_RUNS = 10 as const
/** Maximum attempts per run in the pipeline ledger (up to 3 ingest + 2 publish; `MAX_ATTEMPTS`). */
export const OPERATIONS_MAX_ATTEMPTS_PER_RUN = 5 as const
export const OPERATIONS_INGEST_MAX_ATTEMPTS = 3 as const
export const OPERATIONS_PUBLISH_MAX_ATTEMPTS = 2 as const
/** Upper bound on `run_id` enforced by `backend/pipeline_monitor.py` (`2**31 - 1`). */
export const OPERATIONS_MAX_RUN_ID = 2_147_483_647 as const
/** Startup grace before `supervision === 'not_held'` implies `awaiting_recovery === true` (`GRACE_SECONDS`). */
export const OPERATIONS_GRACE_SECONDS = 30 as const

export const OPERATIONS_MAX_STRING = 1000
export const OPERATIONS_MAX_COUNT = Number.MAX_SAFE_INTEGER

export const OPERATIONS_ERROR_CODES = [
  'VALIDATION_ERROR',
  'NOT_FOUND',
  'METHOD_NOT_ALLOWED',
  'INTERNAL_ERROR',
] as const
export type OperationsErrorCode = (typeof OPERATIONS_ERROR_CODES)[number]

/** Evidence tags emitted on Operations payloads (`OperationsEvidenceLegend` keys). */
export const OPERATIONS_EVIDENCE_KINDS = ['observed', 'historical', 'unavailable'] as const
export type OperationsEvidenceKind = (typeof OPERATIONS_EVIDENCE_KINDS)[number]

/**
 * Epistemic classification used across Operations views to distinguish measured observations, retained
 * historical records, inconclusive/unknown facts, and unavailable observations.
 */
export const OPERATIONS_EPISTEMIC_STATES = ['observed', 'historical', 'unknown', 'unavailable'] as const
export type OperationsEpistemicState = (typeof OPERATIONS_EPISTEMIC_STATES)[number]

export const OPERATIONS_READINESS_STATUSES = ['ready', 'degraded', 'not_ready'] as const
export type OperationsReadinessStatus = (typeof OPERATIONS_READINESS_STATUSES)[number]

export const OPERATIONS_DATABASE_STATES = ['ok', 'failed'] as const
export type OperationsDatabaseState = (typeof OPERATIONS_DATABASE_STATES)[number]

export const OPERATIONS_PUBLICATION_CHECK_STATES = ['observed', 'missing', 'unknown'] as const
export type OperationsPublicationCheckState = (typeof OPERATIONS_PUBLICATION_CHECK_STATES)[number]

export const OPERATIONS_PUBLICATION_REASONS = ['missing', 'unknown', 'unobserved'] as const
export type OperationsPublicationReason = (typeof OPERATIONS_PUBLICATION_REASONS)[number]

export const OPERATIONS_OPTIONAL_COMPONENT_STATES = ['loaded', 'unavailable'] as const
export type OperationsOptionalComponentState = (typeof OPERATIONS_OPTIONAL_COMPONENT_STATES)[number]

export const OPERATIONS_LAB_STATES = ['available', 'stale', 'missing', 'invalid', 'unobservable'] as const
export type OperationsLabState = (typeof OPERATIONS_LAB_STATES)[number]

export const OPERATIONS_COPILOT_STATES = ['configured', 'not_activated'] as const
export type OperationsCopilotState = (typeof OPERATIONS_COPILOT_STATES)[number]

/** All ten evidence availability states emitted by `backend/observability.py` and `backend/operations_http.py`. */
export const OPERATIONS_EVIDENCE_AVAILABILITIES = [
  ...QUALITY_AVAILABILITIES,
  'inventory_unavailable',
  'publication_unobserved',
  'publication_changed',
] as const
export type OperationsEvidenceAvailability = (typeof OPERATIONS_EVIDENCE_AVAILABILITIES)[number]

export const OPERATIONS_CHECK_STATUSES = QUALITY_STATUSES
export type OperationsCheckStatus = QualityStatus
export const OPERATIONS_EXECUTED_CHECK_STATUSES = QUALITY_EXECUTED_STATUSES

export const OPERATIONS_DBT_MODEL_STATUSES = QUALITY_MODEL_STATUSES
export type OperationsDbtModelStatus = QualityModelStatus

export const OPERATIONS_COMPLETENESS = QUALITY_COMPLETENESS
export type OperationsCompleteness = QualityCompleteness

export const OPERATIONS_LEDGER_STATES = [
  'observed',
  'empty',
  'not_installed',
  'incompatible',
  'unavailable',
] as const
export type OperationsLedgerState = (typeof OPERATIONS_LEDGER_STATES)[number]

export const OPERATIONS_LEDGER_REASONS = ['unreachable', 'timeout', 'denied', 'read_failed'] as const
export type OperationsLedgerReason = (typeof OPERATIONS_LEDGER_REASONS)[number]

export const OPERATIONS_ATTRIBUTIONS = [
  'attributed',
  'unattributed',
  'outside_window',
  'no_publication',
  'publication_changed',
  'unobserved',
] as const
export type OperationsAttribution = (typeof OPERATIONS_ATTRIBUTIONS)[number]

export const OPERATIONS_RUN_STATES = ['running', 'succeeded', 'failed', 'cancelled', 'interrupted'] as const
export type OperationsRunState = (typeof OPERATIONS_RUN_STATES)[number]

export const OPERATIONS_ATTEMPT_STATES = [
  'running',
  'succeeded',
  'failed',
  'timed_out',
  'cancelled',
  'interrupted',
] as const
export type OperationsAttemptState = (typeof OPERATIONS_ATTEMPT_STATES)[number]

export const OPERATIONS_STAGES = ['ingest', 'publish'] as const
export type OperationsStage = (typeof OPERATIONS_STAGES)[number]

export const OPERATIONS_SOURCES = QUALITY_DATASET_SOURCES
export type OperationsSource = QualityDatasetSource

export const OPERATIONS_OUTCOMES = ['published', 'already_current'] as const
export type OperationsOutcome = (typeof OPERATIONS_OUTCOMES)[number]

export const OPERATIONS_ATTEMPT_RESULTS = [
  'loaded',
  'already_loaded',
  'published',
  'already_current',
] as const
export type OperationsAttemptResult = (typeof OPERATIONS_ATTEMPT_RESULTS)[number]

export const OPERATIONS_SUPERVISION_STATES = ['held', 'not_held', 'unknown', 'not_applicable'] as const
export type OperationsSupervision = (typeof OPERATIONS_SUPERVISION_STATES)[number]

export const OPERATIONS_ACTIVE_SUPERVISION_STATES = ['held', 'not_held', 'unknown'] as const
export type OperationsActiveSupervision = (typeof OPERATIONS_ACTIVE_SUPERVISION_STATES)[number]

export const OPERATIONS_PUBLISH_ATTEMPTS = [1, 2] as const
export type OperationsPublishAttempt = (typeof OPERATIONS_PUBLISH_ATTEMPTS)[number]

/** Closed vocabulary of 21 error classes from `backend/pipeline_monitor.py` (`ERROR_CLASSES`). */
export const OPERATIONS_ERROR_CLASSES = [
  'lock_busy',
  'db_unavailable',
  'db_auth',
  'db_error',
  'fenced',
  'ingest_rejected',
  'publish_rejected',
  'dbt_exit_1',
  'dbt_exit_2',
  'dbt_exit_other',
  'retention_missing',
  'input_error',
  'input_changed',
  'identity_mismatch',
  'evidence_missing',
  'timeout',
  'killed',
  'containment_unconfirmed',
  'supervision_lost',
  'orchestrator_lost',
  'internal',
] as const
export type OperationsErrorClass = (typeof OPERATIONS_ERROR_CLASSES)[number]

export interface OperationsErrorDetails {
  code: OperationsErrorCode
  message: string
  request_id: string
}

export interface OperationsErrorBody {
  error: OperationsErrorDetails
}

export interface OperationsEvidenceLegend {
  observed: string
  historical: string
  unavailable: string
}

export interface OperationsReadinessChecks {
  database: OperationsDatabaseState
  publication: OperationsPublicationCheckState
}

export interface OperationsOptionalComponents {
  catalog: OperationsOptionalComponentState
  quality_inventory: OperationsOptionalComponentState
}

export interface OperationsReadiness {
  evidence: 'observed'
  observed_at: string
  status: OperationsReadinessStatus
  checks: OperationsReadinessChecks
  optional: OperationsOptionalComponents
}

export interface OperationsCoverageDates {
  start_date: string
  end_date: string
}

/**
 * Publication identity observed by `ops.light`. Business coverage dates describe the historical dataset and
 * are never a staleness signal; `published_age_seconds` is informational only.
 */
export interface OperationsPublication {
  evidence: 'observed' | 'unavailable'
  observed_at: string
  dataset_version: string | null
  source: string | null
  published_at: string | null
  published_age_seconds: number | null
  coverage: OperationsCoverageDates | null
  reason: OperationsPublicationReason | null
  note: string
}

/** Component state; `observed_at` comes from the 30 s `ops.heavy` cache independently of `readiness.observed_at`. */
export interface OperationsComponents {
  observed_at: string
  catalog: OperationsOptionalComponentState
  quality_inventory: OperationsOptionalComponentState
  forecasting_lab: OperationsLabState
  copilot: OperationsCopilotState
}

export type OperationsCheckStatusCounts = Record<OperationsCheckStatus, number>

export interface OperationsCheckCoverage {
  executed: number
  declared: number
}

export interface OperationsChecksStatus {
  evidence: 'historical' | 'unavailable'
  observed_at: string
  availability: OperationsEvidenceAvailability
  dataset_version: string | null
  declared: number | null
  by_status: OperationsCheckStatusCounts | null
  coverage: OperationsCheckCoverage | null
  note: string
}

export type OperationsDbtModelCounts = Record<OperationsDbtModelStatus, number>

export interface OperationsDbtLastRun {
  started_at: string
  recorded_at: string
  duration_seconds: number
  models: OperationsDbtModelCounts
  completeness: OperationsCompleteness
}

export interface OperationsDbtEvidence {
  evidence: 'historical' | 'unavailable'
  observed_at: string
  availability: OperationsEvidenceAvailability
  dataset_version: string | null
  last_run: OperationsDbtLastRun | null
  reason: OperationsEvidenceAvailability | null
  history: string
}

export interface OperationsWindow {
  max_runs: number
  runs: number
  truncated: boolean
}

export interface OperationsTotals {
  scope: 'recent_window'
  running: number
  succeeded: number
  failed: number
  cancelled: number
  interrupted: number
  recovered: number
}

export interface OperationsCurrentPublication {
  attribution: OperationsAttribution
  run_id: number | null
  dataset_version: string | null
  published_at: string | null
}

/**
 * Populated only when `runs[0].state === 'running'`. Never relabelled `interrupted` even when
 * `supervision === 'not_held'` and `awaiting_recovery === true`.
 */
export interface OperationsActiveRun {
  run_id: number
  source: OperationsSource
  state: 'running'
  started_at: string
  elapsed_seconds: number | null
  cancel_requested_at: string | null
  supervision: OperationsActiveSupervision
  awaiting_recovery: boolean | null
}

export interface OperationsRunPublication {
  dataset_version: string
  published_at: string
  publish_attempt: OperationsPublishAttempt
  is_current: boolean | null
}

export interface OperationsAttempt {
  stage: OperationsStage
  attempt: number
  state: OperationsAttemptState
  result: OperationsAttemptResult | null
  error_class: OperationsErrorClass | null
  started_at: string
  finished_at: string | null
  duration_seconds: number | null
}

export interface OperationsRun {
  run_id: number
  source: OperationsSource
  state: OperationsRunState
  outcome: OperationsOutcome | null
  error_class: OperationsErrorClass | null
  recovered: boolean
  cancel_requested_at: string | null
  started_at: string
  finished_at: string | null
  duration_seconds: number | null
  elapsed_seconds: number | null
  supervision: OperationsSupervision
  awaiting_recovery: boolean | null
  publication: OperationsRunPublication | null
  attempts: OperationsAttempt[]
}

export interface OperationsOrchestrationSummary {
  evidence: 'observed' | 'unavailable'
  state: OperationsLedgerState
  reason: OperationsLedgerReason | null
  observed_at: string
  window: OperationsWindow | null
  totals: OperationsTotals | null
  last_success_in_window_finished_at: string | null
  current_publication: OperationsCurrentPublication
  active_run: OperationsActiveRun | null
}

export interface OperationsOrchestrationDetail extends OperationsOrchestrationSummary {
  runs: OperationsRun[]
  note: string
}

/** `GET /api/v1/operations/health` response. Sections carry independent `observed_at` timestamps. */
export interface OperationsHealth {
  generated_at: string
  evidence_legend: OperationsEvidenceLegend
  readiness: OperationsReadiness
  publication: OperationsPublication
  components: OperationsComponents
  quality: OperationsChecksStatus
  orchestration: OperationsOrchestrationSummary
}

/** `GET /api/v1/operations/pipeline` response. Sections carry independent `observed_at` timestamps. */
export interface OperationsPipeline {
  generated_at: string
  evidence_legend: OperationsEvidenceLegend
  publication: OperationsPublication
  dbt_evidence: OperationsDbtEvidence
  orchestration: OperationsOrchestrationDetail
}

/**
 * Publication identity observed on one Operations response, retaining its observation timestamp so separate
 * responses are compared without merging them into an atomic snapshot.
 */
export interface OperationsPublicationIdentity {
  evidence: 'observed' | 'unavailable'
  observed_at: string
  dataset_version: string | null
  published_at: string | null
  reason: OperationsPublicationReason | null
}

export type OperationsPublicationComparison =
  | {
      status: 'same_publication'
      dataset_version: string
      published_at: string
      observed_at: readonly [string, string]
      same_observation_instant: boolean
    }
  | {
      status: 'different_publication'
      fields: readonly ('dataset_version' | 'published_at')[]
      observed_at: readonly [string, string]
      reason: string
    }
  | {
      status: 'unknown'
      observed_at: readonly [string | null, string | null]
      reason: string
    }

/** Raw Operations transport (HTTP or fixture). Responses are unchecked. */
export interface OperationsTransport {
  getHealth(signal?: AbortSignal): Promise<unknown>
  getPipeline(signal?: AbortSignal): Promise<unknown>
}

/** Validated Operations API client: every response is strictly runtime-validated. */
export interface OperationsApi {
  getHealth(signal?: AbortSignal): Promise<OperationsHealth>
  getPipeline(signal?: AbortSignal): Promise<OperationsPipeline>
}
