// Mirrors the four accepted Quality endpoints (contracts/openapi.yaml, backend/quality.py, and backend/quality_http.py
// at accepted backend commit 3d887cb25f95a405bb80ef2571a7cb27adc37a26, DP-06B-I):
// GET /api/v1/quality, /api/v1/quality/checks, /api/v1/quality/checks/{check_id}, /api/v1/quality/evidence.

export const QUALITY_SCHEMA_VERSION = 'dp06b-2' as const

export const QUALITY_DIMENSIONS = [
  'completeness',
  'uniqueness',
  'referential_integrity',
  'validity',
  'consistency',
  'source_reconciliation',
  'aggregation_reconciliation',
  'schema_conformity',
  'temporal_coverage',
] as const
export type QualityDimension = (typeof QUALITY_DIMENSIONS)[number]

export const QUALITY_STATUSES = [
  'passed',
  'failed',
  'errored',
  'skipped',
  'not_executed',
  'unavailable',
] as const
export type QualityStatus = (typeof QUALITY_STATUSES)[number]

/** Statuses counted in `coverage.executed` (`backend/quality.py`: EXECUTED). */
export const QUALITY_EXECUTED_STATUSES = ['passed', 'failed', 'errored'] as const
export type QualityExecutedStatus = (typeof QUALITY_EXECUTED_STATUSES)[number]

export const QUALITY_KINDS = [
  'dbt_generic',
  'dbt_singular',
  'publisher_gate',
  'runtime_observation',
] as const
export type QualityKind = (typeof QUALITY_KINDS)[number]

export const QUALITY_SOURCES = [
  'dbt_run_results',
  'publisher_transaction',
  'runtime_observation',
] as const
export type QualitySource = (typeof QUALITY_SOURCES)[number]

export const QUALITY_SEVERITIES = ['error', 'warn'] as const
export type QualitySeverity = (typeof QUALITY_SEVERITIES)[number]

/** Completeness of retained evidence (distinct from retention availability and check pass/fail outcome). */
export const QUALITY_COMPLETENESS = ['complete', 'partial'] as const
export type QualityCompleteness = (typeof QUALITY_COMPLETENESS)[number]

/** All seven evidence availability states emitted by `backend/quality_http.py`. */
export const QUALITY_AVAILABILITIES = [
  'retained',
  'not_retained',
  'not_installed',
  'unobserved',
  'unavailable',
  'invalid',
  'incompatible',
] as const
export type QualityAvailability = (typeof QUALITY_AVAILABILITIES)[number]

export const QUALITY_INVENTORY_ORIGINS = ['publication', 'current_build'] as const
export type QualityInventoryOrigin = (typeof QUALITY_INVENTORY_ORIGINS)[number]

export const QUALITY_PUBLICATION_STATES = ['observed', 'not_observed'] as const
export type QualityPublicationState = (typeof QUALITY_PUBLICATION_STATES)[number]

export const QUALITY_MODEL_STATUSES = ['success', 'error', 'skipped', 'not_executed'] as const
export type QualityModelStatus = (typeof QUALITY_MODEL_STATUSES)[number]

export const QUALITY_DATASET_SOURCES = ['olist', 'synthetic'] as const
export type QualityDatasetSource = (typeof QUALITY_DATASET_SOURCES)[number]

/** The nine Olist source files enforced by `backend/quality.py` (`SOURCE_FILES`) for reconciliation rows. */
export const QUALITY_SOURCE_FILES = [
  'olist_customers_dataset.csv',
  'olist_geolocation_dataset.csv',
  'olist_order_items_dataset.csv',
  'olist_order_payments_dataset.csv',
  'olist_order_reviews_dataset.csv',
  'olist_orders_dataset.csv',
  'olist_products_dataset.csv',
  'olist_sellers_dataset.csv',
  'product_category_name_translation.csv',
] as const
export type QualitySourceFile = (typeof QUALITY_SOURCE_FILES)[number]

export const QUALITY_PUBLISHER_REF = 'publisher_transaction' as const

export const QUALITY_CHECK_ID = /^dq\.[a-z0-9]+\.[a-z0-9_]{1,80}$/
export const QUALITY_OBJECT_ID = /^(source|bronze|silver|gold|reporting|metric)\.[a-z0-9_]+(\.[a-z0-9]+)?$/
export const QUALITY_SHA256 = /^[0-9a-f]{64}$/
export const QUALITY_INVOCATION_ID = /^[0-9a-f-]{8,64}$/
export const QUALITY_DBT_VERSION = /^[0-9A-Za-z.+-]{1,32}$/
export const QUALITY_DBT_ID = /^(model|test)\.datapilot\.[A-Za-z0-9_.]{1,200}$/
export const QUALITY_SOURCE_FILE = /^[a-z0-9_]+\.csv$/
export const QUALITY_DATASET_VERSION = /^(olist|synthetic)-([0-9a-f]{64})-([0-9a-f]{64})$/

export const QUALITY_ID_MAX = 100
export const QUALITY_PAGE_MAX = 100
export const QUALITY_PAGE_SIZE_MAX = 100
export const QUALITY_DEFAULT_PAGE_SIZE = 50
export const QUALITY_MAX_CHECKS = 500
export const QUALITY_MAX_MODELS = 200
export const QUALITY_MAX_STRING = 1000
export const QUALITY_MAX_NAME = 200
export const QUALITY_MAX_REF = 300
export const QUALITY_MAX_COUNT = Number.MAX_SAFE_INTEGER

/** Raw dataset row observed from `gold.v_dataset`. In `invalid` identity states, `dataset_version` or `source` may be malformed. */
export interface QualityDataset {
  dataset_version: string
  source: string
  published_at: string
  coverage_start: string
  coverage_end: string
}

/**
 * Evidence retention state for the observed publication.
 * Note: `availability === 'retained'` means validated retained evidence exists; `completeness` describes whether every
 * retained check/model has a recorded verdict; neither guarantees that all declared checks (including runtime observations) passed.
 */
export interface QualityEvidenceState {
  availability: QualityAvailability
  explanation: string
  rejection_code: string | null
  completeness: QualityCompleteness | null
  evidence_digest: string | null
  invocation_id: string | null
}

/** Request-time observation. Separate HTTP requests are not one snapshot: compare exact publication identity fields. */
export interface QualityPublication {
  state: QualityPublicationState
  dataset: QualityDataset | null
  evidence: QualityEvidenceState
}

export type QualityStatusCounts = Record<QualityStatus, number>
export type QualityDimensionCounts = QualityStatusCounts & { declared: number }
export type QualityLegend = Record<QualityStatus, string>

export interface QualityCoverage {
  executed: number
  declared: number
}

export interface QualityFailureRows {
  sum_of_reported_rows: number
  reported_for_checks: number
  note: string
}

export interface QualitySummary {
  schema_version: string
  inventory_digest: string
  inventory_origin: QualityInventoryOrigin
  publication: QualityPublication
  declared: number
  by_status: QualityStatusCounts
  by_dimension: Partial<Record<QualityDimension, QualityDimensionCounts>>
  coverage: QualityCoverage
  failure_rows: QualityFailureRows
  legend: QualityLegend
}

export interface QualityCheckItem {
  id: string
  name: string
  dimension: QualityDimension
  kind: QualityKind
  severity: QualitySeverity
  gates_publication: boolean
  objects: string[]
  status: QualityStatus
  failure_rows: number | null
  completed_at: string | null
}

export interface QualityCheckList {
  inventory_digest: string
  inventory_origin: QualityInventoryOrigin
  dataset_version: string | null
  evidence_digest: string | null
  evidence_availability: QualityAvailability
  page: number
  page_size: number
  total_items: number
  items: QualityCheckItem[]
}

export interface QualityCheckDefinition {
  id: string
  name: string
  dimension: QualityDimension
  kind: QualityKind
  severity: QualitySeverity
  gates_publication: boolean
  objects: string[]
  columns: string[]
  definition: string
  expected: string
  source: QualitySource
  dbt_name: string | null
  dbt_unique_id: string | null
}

export interface QualityCheckResult {
  check_id: string
  status: QualityStatus
  observed: string | null
  failure_rows: number | null
  completed_at: string | null
  evidence_ref: string | null
  reason: string | null
}

export interface QualityCheckDetail {
  inventory_digest: string
  inventory_origin: QualityInventoryOrigin
  dataset_version: string | null
  evidence_digest: string | null
  evidence_availability: QualityAvailability
  definition: QualityCheckDefinition
  result: QualityCheckResult
}

export interface QualityIdentity {
  dataset_version: string
  source: QualityDatasetSource
  archive_sha256: string
  definitions_revision: string
  batch_id: number
  invocation_id: string
  dbt_version: string
  generated_at: string
  invocation_started_at: string | null
  schema_version: string
  inventory_digest: string
}

export interface QualityModelExecution {
  object_id: string
  status: QualityModelStatus
  completed_at: string | null
  evidence_ref: string | null
}

export interface QualityReconciliationRow {
  source_file: QualitySourceFile
  ledger_rows: number
  bronze_rows: number
  retained_rows: number
  reconciled: boolean
}

export interface QualityReconciliationTotals {
  files: number
  reconciled_files: number
  ledger_rows: number
  bronze_rows: number
  retained_rows: number
}

export interface QualityEvidence {
  publication: QualityPublication
  identity: QualityIdentity | null
  models: QualityModelExecution[]
  reconciliation: QualityReconciliationRow[]
  reconciliation_totals: QualityReconciliationTotals | null
}

export interface QualityModelDefinition {
  object_id: string
  unique_id: string
}

export interface QualityInventory {
  schema_version: string
  checks: QualityCheckDefinition[]
  models: QualityModelDefinition[]
  inventory_digest: string
}

export interface QualityChecksFilter {
  dimension?: QualityDimension
  status?: QualityStatus
  kind?: QualityKind
  object_id?: string
}

/**
 * Publication snapshot identity fields actually present on a given Quality endpoint response.
 * Optional properties are omitted when an endpoint does not return that field; `null` means the
 * endpoint returns the field and its value is null. Timestamp equivalence uses microsecond-precision
 * instant comparison, and missing publication observation is never treated as snapshot agreement.
 */
export interface QualitySnapshotIdentity {
  dataset_version: string | null
  evidence_digest: string | null
  evidence_availability: QualityAvailability
  inventory_digest?: string
  inventory_origin?: QualityInventoryOrigin
  published_at?: string | null
  invocation_id?: string | null
  rejection_code?: string | null
}

/** Raw Quality transport (HTTP or fixture). Responses are unchecked. */
export interface QualityTransport {
  getSummary(signal?: AbortSignal): Promise<unknown>
  listChecks(filter: QualityChecksFilter, page: number, pageSize: number, signal?: AbortSignal): Promise<unknown>
  getCheck(checkId: string, signal?: AbortSignal): Promise<unknown>
  getEvidence(signal?: AbortSignal): Promise<unknown>
}

/** Validated Quality API client: every response is runtime-validated and bound to its request. */
export interface QualityApi {
  getSummary(signal?: AbortSignal): Promise<QualitySummary>
  listChecks(filter: QualityChecksFilter, page: number, pageSize: number, signal?: AbortSignal): Promise<QualityCheckList>
  getCheck(checkId: string, signal?: AbortSignal): Promise<QualityCheckDetail>
  getEvidence(signal?: AbortSignal): Promise<QualityEvidence>
}
