import { instantMicros, isDate } from '../lib/dates'
import { ApiError } from './errors'
import {
  QUALITY_AVAILABILITIES,
  QUALITY_CHECK_ID,
  QUALITY_COMPLETENESS,
  QUALITY_DATASET_SOURCES,
  QUALITY_DATASET_VERSION,
  QUALITY_DBT_ID,
  QUALITY_DBT_VERSION,
  QUALITY_DIMENSIONS,
  QUALITY_EXECUTED_STATUSES,
  QUALITY_ID_MAX,
  QUALITY_INVENTORY_ORIGINS,
  QUALITY_INVOCATION_ID,
  QUALITY_KINDS,
  QUALITY_MAX_CHECKS,
  QUALITY_MAX_COUNT,
  QUALITY_MAX_MODELS,
  QUALITY_MAX_NAME,
  QUALITY_MAX_REF,
  QUALITY_MAX_STRING,
  QUALITY_MODEL_STATUSES,
  QUALITY_OBJECT_ID,
  QUALITY_PAGE_MAX,
  QUALITY_PAGE_SIZE_MAX,
  QUALITY_PUBLICATION_STATES,
  QUALITY_PUBLISHER_REF,
  QUALITY_SCHEMA_VERSION,
  QUALITY_SEVERITIES,
  QUALITY_SHA256,
  QUALITY_SOURCES,
  QUALITY_SOURCE_FILE,
  QUALITY_SOURCE_FILES,
  QUALITY_STATUSES,
  type QualityApi,
  type QualityAvailability,
  type QualityCheckDefinition,
  type QualityCheckDetail,
  type QualityCheckItem,
  type QualityCheckList,
  type QualityCheckResult,
  type QualityChecksFilter,
  type QualityDataset,
  type QualityDimension,
  type QualityDimensionCounts,
  type QualityEvidence,
  type QualityEvidenceState,
  type QualityIdentity,
  type QualityInventory,
  type QualityInventoryOrigin,
  type QualityKind,
  type QualityModelDefinition,
  type QualityModelExecution,
  type QualityPublication,
  type QualityReconciliationRow,
  type QualityReconciliationTotals,
  type QualitySnapshotIdentity,
  type QualitySource,
  type QualitySourceFile,
  type QualityStatus,
  type QualityStatusCounts,
  type QualitySummary,
  type QualityTransport,
} from './quality-types'

// Runtime validation for the four DP-06B-I Quality endpoints. Every response schema uses
// `additionalProperties: false`, so missing or unknown fields become BAD_RESPONSE.
//
// Validation boundary:
// - These parsers enforce the OpenAPI schema (`contracts/openapi.yaml`) and verified `backend/quality.py`
//   domain invariants without hardcoding inventory counts or rejecting legitimate degraded responses.
// - Under the accepted `3d887cb` backend (`backend/quality_http.py:resolve`), `load_record(eligible_only=True)`
//   additionally rejects any stored record with non-passing dbt/gate checks, non-success models, `partial`
//   completeness, or missing/unreconciled source files to `availability: 'invalid'` (`not_eligible`).
// - `parseQuality*` intentionally allows contract-valid retained failed/partial/unreconciled payloads for
//   schema parity while rejecting domain contradictions; use `isPublicationEligibleEvidence` when checking
//   whether `/evidence` satisfies `3d887cb`'s publication eligibility gate.

function bad(what: string, why: string): never {
  throw new ApiError(200, 'BAD_RESPONSE', `The API returned unexpected quality data (${what}: ${why}). Try again, or contact support.`)
}

type Obj = Record<string, unknown>

const obj = (v: unknown, what: string): Obj =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : bad(what, 'expected an object')

const arr = (v: unknown, what: string, max = Infinity): unknown[] =>
  Array.isArray(v) && v.length <= max ? v : bad(what, max === Infinity ? 'expected a list' : `expected a list of at most ${max}`)

const exact = (o: Obj, keys: readonly string[], what: string) => {
  const extra = Object.keys(o).filter((k) => !keys.includes(k))
  const missing = keys.filter((k) => !(k in o))
  if (extra.length || missing.length) bad(what, extra.length ? `unexpected field ${extra[0]}` : `missing field ${missing[0]}`)
}

const str = (v: unknown, what: string, max = QUALITY_MAX_STRING): string =>
  typeof v === 'string' && v.length > 0 && v.length <= max ? v : bad(what, `expected text of 1..${max} characters`)

const strAllowEmpty = (v: unknown, what: string, max = QUALITY_MAX_STRING): string =>
  typeof v === 'string' && v.length <= max ? v : bad(what, `expected text of 0..${max} characters`)

const nstr = (v: unknown, what: string, max = QUALITY_MAX_STRING): string | null =>
  v === null ? null : str(v, what, max)

const bool = (v: unknown, what: string): boolean =>
  typeof v === 'boolean' ? v : bad(what, 'expected true or false')

const int = (v: unknown, what: string, lo = 0, hi = QUALITY_MAX_COUNT): number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= lo && v <= hi ? v : bad(what, `expected an integer from ${lo} to ${hi}`)

const nint = (v: unknown, what: string, lo = 0, hi = QUALITY_MAX_COUNT): number | null =>
  v === null ? null : int(v, what, lo, hi)

const oneOf = <T extends string>(set: readonly T[], v: unknown, what: string): T =>
  set.includes(v as T) ? (v as T) : bad(what, 'unknown value')

const sha256 = (v: unknown, what: string): string =>
  typeof v === 'string' && QUALITY_SHA256.test(v) ? v : bad(what, 'expected a 64-character lowercase hex digest')

const checkId = (v: unknown, what: string): string =>
  typeof v === 'string' && v.length <= QUALITY_ID_MAX && QUALITY_CHECK_ID.test(v) ? v : bad(what, 'not a quality check id')

const objectId = (v: unknown, what: string): string =>
  typeof v === 'string' && v.length <= QUALITY_ID_MAX && QUALITY_OBJECT_ID.test(v) ? v : bad(what, 'not a catalog object id')

const invocationId = (v: unknown, what: string): string =>
  typeof v === 'string' && QUALITY_INVOCATION_ID.test(v) ? v : bad(what, 'not a valid invocation id')

const dbtVersion = (v: unknown, what: string): string =>
  typeof v === 'string' && QUALITY_DBT_VERSION.test(v) ? v : bad(what, 'not a valid dbt version')

const dbtId = (v: unknown, what: string, prefix: 'model.' | 'test.'): string =>
  typeof v === 'string' && v.length <= QUALITY_MAX_REF && v.startsWith(prefix) && QUALITY_DBT_ID.test(v)
    ? v
    : bad(what, `expected a dbt ${prefix.slice(0, -1)} unique_id`)

const isoDate = (v: unknown, what: string): string =>
  typeof v === 'string' && isDate(v) ? v : bad(what, 'expected a valid YYYY-MM-DD date')

const isoDateTime = (v: unknown, what: string): string =>
  instantMicros(v) !== undefined ? (v as string) : bad(what, 'expected an RFC 3339 timestamp with a time zone')

const nIsoDateTime = (v: unknown, what: string): string | null =>
  v === null ? null : isoDateTime(v, what)

const EXPECTED_SOURCE: Record<QualityKind, QualitySource> = {
  dbt_generic: 'dbt_run_results',
  dbt_singular: 'dbt_run_results',
  publisher_gate: 'publisher_transaction',
  runtime_observation: 'runtime_observation',
}

const REJECTION_REQUIRED: ReadonlySet<QualityAvailability> = new Set(['unavailable', 'invalid', 'incompatible'])
const REJECTION_FORBIDDEN: ReadonlySet<QualityAvailability> = new Set(['retained', 'not_retained', 'not_installed', 'unobserved'])
const EXECUTED_SET: ReadonlySet<QualityStatus> = new Set(QUALITY_EXECUTED_STATUSES)
const SOURCE_FILE_SET: ReadonlySet<string> = new Set(QUALITY_SOURCE_FILES)

function safeAdd(a: number, b: number, what: string): number {
  const total = a + b
  if (!Number.isSafeInteger(total) || total > QUALITY_MAX_COUNT) bad(what, 'sum exceeds safe integer bound')
  return total
}

function isStrictAscending(values: readonly string[]): boolean {
  for (let i = 1; i < values.length; i++) {
    if (values[i - 1] >= values[i]) return false
  }
  return true
}

function parseDataset(v: unknown, what: string, allowEmptyIdentity = false): QualityDataset {
  const o = obj(v, what)
  exact(o, ['dataset_version', 'source', 'published_at', 'coverage_start', 'coverage_end'], what)
  const text = allowEmptyIdentity ? strAllowEmpty : str
  return {
    dataset_version: text(o.dataset_version, `${what}.dataset_version`),
    source: text(o.source, `${what}.source`),
    published_at: isoDateTime(o.published_at, `${what}.published_at`),
    coverage_start: isoDate(o.coverage_start, `${what}.coverage_start`),
    coverage_end: isoDate(o.coverage_end, `${what}.coverage_end`),
  }
}

function parseEvidenceState(v: unknown, what: string): QualityEvidenceState {
  const o = obj(v, what)
  exact(o, ['availability', 'explanation', 'rejection_code', 'completeness', 'evidence_digest', 'invocation_id'], what)
  const availability = oneOf(QUALITY_AVAILABILITIES, o.availability, `${what}.availability`)
  const explanation = str(o.explanation, `${what}.explanation`)
  const rejection_code = nstr(o.rejection_code, `${what}.rejection_code`, 200)
  const completeness = o.completeness === null ? null : oneOf(QUALITY_COMPLETENESS, o.completeness, `${what}.completeness`)
  const evidence_digest = o.evidence_digest === null ? null : sha256(o.evidence_digest, `${what}.evidence_digest`)
  const invocation_id = o.invocation_id === null ? null : invocationId(o.invocation_id, `${what}.invocation_id`)

  if (availability === 'retained') {
    if (rejection_code !== null) bad(what, 'retained evidence cannot carry a rejection_code')
    if (completeness === null || evidence_digest === null || invocation_id === null) {
      bad(what, 'retained evidence must carry completeness, evidence_digest and invocation_id')
    }
  } else {
    if (completeness !== null || evidence_digest !== null || invocation_id !== null) {
      bad(what, `non-retained availability ${availability} cannot carry retained evidence fields`)
    }
    if (REJECTION_REQUIRED.has(availability) && rejection_code === null) {
      bad(what, `${availability} availability requires a rejection_code`)
    }
    if (REJECTION_FORBIDDEN.has(availability) && rejection_code !== null) {
      bad(what, `${availability} availability cannot carry a rejection_code`)
    }
  }

  return { availability, explanation, rejection_code, completeness, evidence_digest, invocation_id }
}

function parsePublication(v: unknown, what: string): QualityPublication {
  const o = obj(v, what)
  exact(o, ['state', 'dataset', 'evidence'], what)
  const state = oneOf(QUALITY_PUBLICATION_STATES, o.state, `${what}.state`)
  const evidence = parseEvidenceState(o.evidence, `${what}.evidence`)
  // Under `3d887cb` (`backend/catalog.py:identity`), empty `dataset_version` or `source` produces `availability: 'invalid'` (`identity_malformed`).
  const dataset = o.dataset === null ? null : parseDataset(o.dataset, `${what}.dataset`, evidence.availability === 'invalid')

  if ((state === 'observed') !== (dataset !== null)) {
    bad(what, 'state and dataset disagree')
  }
  if ((state === 'not_observed') !== (evidence.availability === 'unobserved')) {
    bad(what, 'not_observed state must correspond to unobserved availability')
  }
  if (evidence.availability === 'retained' && dataset !== null) {
    const match = QUALITY_DATASET_VERSION.exec(dataset.dataset_version)
    if (!match || match[1] !== dataset.source) {
      bad(`${what}.dataset`, 'retained evidence requires a recognized dataset_version matching source')
    }
  }

  return { state, dataset, evidence }
}

function parseHeader(
  o: Obj,
  what: string,
): {
  inventory_digest: string
  inventory_origin: QualityInventoryOrigin
  dataset_version: string | null
  evidence_digest: string | null
  evidence_availability: QualityAvailability
} {
  const inventory_digest = sha256(o.inventory_digest, `${what}.inventory_digest`)
  const inventory_origin = oneOf(QUALITY_INVENTORY_ORIGINS, o.inventory_origin, `${what}.inventory_origin`)
  const evidence_availability = oneOf(QUALITY_AVAILABILITIES, o.evidence_availability, `${what}.evidence_availability`)
  const dataset_version =
    o.dataset_version === null
      ? null
      : evidence_availability === 'invalid'
        ? strAllowEmpty(o.dataset_version, `${what}.dataset_version`)
        : str(o.dataset_version, `${what}.dataset_version`)
  const evidence_digest = o.evidence_digest === null ? null : sha256(o.evidence_digest, `${what}.evidence_digest`)

  if ((inventory_origin === 'publication') !== (evidence_availability === 'retained')) {
    bad(what, 'inventory_origin disagrees with evidence_availability')
  }
  if ((evidence_digest !== null) !== (evidence_availability === 'retained')) {
    bad(what, 'evidence_digest disagrees with evidence_availability')
  }
  if ((dataset_version === null) !== (evidence_availability === 'unobserved')) {
    bad(what, 'dataset_version disagrees with evidence_availability')
  }
  if (evidence_availability === 'retained' && dataset_version !== null && !QUALITY_DATASET_VERSION.test(dataset_version)) {
    bad(`${what}.dataset_version`, 'retained evidence requires a recognized dataset_version')
  }

  return { inventory_digest, inventory_origin, dataset_version, evidence_digest, evidence_availability }
}

function parseStatusCounts(v: unknown, what: string, max: number): QualityStatusCounts {
  const o = obj(v, what)
  exact(o, QUALITY_STATUSES, what)
  return {
    passed: int(o.passed, `${what}.passed`, 0, max),
    failed: int(o.failed, `${what}.failed`, 0, max),
    errored: int(o.errored, `${what}.errored`, 0, max),
    skipped: int(o.skipped, `${what}.skipped`, 0, max),
    not_executed: int(o.not_executed, `${what}.not_executed`, 0, max),
    unavailable: int(o.unavailable, `${what}.unavailable`, 0, max),
  }
}

const sumStatuses = (c: QualityStatusCounts): number =>
  c.passed + c.failed + c.errored + c.skipped + c.not_executed + c.unavailable

export function parseQualitySummary(v: unknown): QualitySummary {
  const o = obj(v, 'quality')
  exact(
    o,
    ['schema_version', 'inventory_digest', 'inventory_origin', 'publication', 'declared', 'by_status', 'by_dimension', 'coverage', 'failure_rows', 'legend'],
    'quality',
  )
  const schema_version = str(o.schema_version, 'quality.schema_version', 64)
  if (schema_version !== QUALITY_SCHEMA_VERSION) bad('quality.schema_version', `unsupported schema version ${schema_version}`)
  const inventory_digest = sha256(o.inventory_digest, 'quality.inventory_digest')
  const inventory_origin = oneOf(QUALITY_INVENTORY_ORIGINS, o.inventory_origin, 'quality.inventory_origin')
  const publication = parsePublication(o.publication, 'quality.publication')
  if ((inventory_origin === 'publication') !== (publication.evidence.availability === 'retained')) {
    bad('quality', 'inventory_origin disagrees with publication.evidence.availability')
  }

  const declared = int(o.declared, 'quality.declared', 1, QUALITY_MAX_CHECKS)
  const by_status = parseStatusCounts(o.by_status, 'quality.by_status', declared)
  if (sumStatuses(by_status) !== declared) bad('quality.by_status', 'status counts do not sum to declared')

  const rawDims = obj(o.by_dimension, 'quality.by_dimension')
  const dimKeys = Object.keys(rawDims)
  if (dimKeys.length === 0) bad('quality.by_dimension', 'expected at least one dimension')
  const by_dimension: Partial<Record<QualityDimension, QualityDimensionCounts>> = {}
  const dimStatusTotals: QualityStatusCounts = { passed: 0, failed: 0, errored: 0, skipped: 0, not_executed: 0, unavailable: 0 }
  let dimDeclaredTotal = 0
  for (const key of dimKeys) {
    const dim = oneOf(QUALITY_DIMENSIONS, key, `quality.by_dimension.${key}`)
    const dObj = obj(rawDims[key], `quality.by_dimension.${dim}`)
    exact(dObj, ['declared', ...QUALITY_STATUSES], `quality.by_dimension.${dim}`)
    const dDeclared = int(dObj.declared, `quality.by_dimension.${dim}.declared`, 1, declared)
    const entry: QualityDimensionCounts = {
      declared: dDeclared,
      passed: int(dObj.passed, `quality.by_dimension.${dim}.passed`, 0, dDeclared),
      failed: int(dObj.failed, `quality.by_dimension.${dim}.failed`, 0, dDeclared),
      errored: int(dObj.errored, `quality.by_dimension.${dim}.errored`, 0, dDeclared),
      skipped: int(dObj.skipped, `quality.by_dimension.${dim}.skipped`, 0, dDeclared),
      not_executed: int(dObj.not_executed, `quality.by_dimension.${dim}.not_executed`, 0, dDeclared),
      unavailable: int(dObj.unavailable, `quality.by_dimension.${dim}.unavailable`, 0, dDeclared),
    }
    if (sumStatuses(entry) !== dDeclared) bad(`quality.by_dimension.${dim}`, 'dimension status counts do not sum to dimension declared')
    by_dimension[dim] = entry
    dimDeclaredTotal += dDeclared
    for (const s of QUALITY_STATUSES) dimStatusTotals[s] += entry[s]
  }
  if (dimDeclaredTotal !== declared) bad('quality.by_dimension', 'dimension declared counts do not sum to declared')
  for (const s of QUALITY_STATUSES) {
    if (dimStatusTotals[s] !== by_status[s]) bad('quality.by_dimension', `dimension totals for ${s} disagree with by_status`)
  }

  const cov = obj(o.coverage, 'quality.coverage')
  exact(cov, ['executed', 'declared'], 'quality.coverage')
  const coverage = {
    executed: int(cov.executed, 'quality.coverage.executed', 0, declared),
    declared: int(cov.declared, 'quality.coverage.declared', 1, QUALITY_MAX_CHECKS),
  }
  const expectedExecuted = by_status.passed + by_status.failed + by_status.errored
  if (coverage.declared !== declared || coverage.executed !== expectedExecuted) {
    bad('quality.coverage', 'coverage counts disagree with declared and by_status')
  }

  const fr = obj(o.failure_rows, 'quality.failure_rows')
  exact(fr, ['sum_of_reported_rows', 'reported_for_checks', 'note'], 'quality.failure_rows')
  const failure_rows = {
    sum_of_reported_rows: int(fr.sum_of_reported_rows, 'quality.failure_rows.sum_of_reported_rows'),
    reported_for_checks: int(fr.reported_for_checks, 'quality.failure_rows.reported_for_checks', 0, declared),
    note: str(fr.note, 'quality.failure_rows.note'),
  }
  if (failure_rows.reported_for_checks > by_status.passed + by_status.failed) {
    bad('quality.failure_rows', 'reported_for_checks exceeds passed + failed checks')
  }
  if (failure_rows.reported_for_checks === 0 && failure_rows.sum_of_reported_rows !== 0) {
    bad('quality.failure_rows', 'sum_of_reported_rows must be 0 when reported_for_checks is 0')
  }
  if (by_status.failed === 0 && failure_rows.sum_of_reported_rows !== 0) {
    bad('quality.failure_rows', 'sum_of_reported_rows must be 0 when no checks failed')
  }
  const minReportingFailures = Math.max(0, failure_rows.reported_for_checks - by_status.passed)
  if (failure_rows.sum_of_reported_rows < minReportingFailures) {
    bad('quality.failure_rows', 'sum_of_reported_rows is smaller than the minimum failing checks that reported a count')
  }

  const leg = obj(o.legend, 'quality.legend')
  exact(leg, QUALITY_STATUSES, 'quality.legend')
  const legend = {
    passed: str(leg.passed, 'quality.legend.passed'),
    failed: str(leg.failed, 'quality.legend.failed'),
    errored: str(leg.errored, 'quality.legend.errored'),
    skipped: str(leg.skipped, 'quality.legend.skipped'),
    not_executed: str(leg.not_executed, 'quality.legend.not_executed'),
    unavailable: str(leg.unavailable, 'quality.legend.unavailable'),
  }

  const availability = publication.evidence.availability
  if (availability === 'unobserved') {
    if (by_status.unavailable !== declared || coverage.executed !== 0) {
      bad('quality', 'unobserved publication cannot report executed checks')
    }
  }
  if (availability !== 'retained') {
    if (by_status.errored !== 0 || by_status.skipped !== 0 || by_status.not_executed !== 0) {
      bad('quality', `non-retained availability ${availability} cannot report errored, skipped or not_executed checks`)
    }
    if (failure_rows.reported_for_checks !== 0 || failure_rows.sum_of_reported_rows !== 0) {
      bad('quality', `non-retained availability ${availability} cannot report failure_rows`)
    }
  } else if (publication.evidence.completeness === 'complete') {
    // `backend/quality.py:is_complete` requires every retained check to be passed/failed, and runtime checks only emit passed/failed/unavailable.
    if (by_status.errored !== 0 || by_status.skipped !== 0 || by_status.not_executed !== 0) {
      bad('quality', 'complete evidence cannot report errored, skipped or not_executed checks')
    }
  }

  return {
    schema_version,
    inventory_digest,
    inventory_origin,
    publication,
    declared,
    by_status,
    by_dimension,
    coverage,
    failure_rows,
    legend,
  }
}

function validateCheckOutcomeRules(
  kind: QualityKind,
  status: QualityStatus,
  failure_rows: number | null,
  completed_at: string | null,
  availability: QualityAvailability,
  what: string,
) {
  if (status === 'passed' && failure_rows !== null && failure_rows !== 0) {
    bad(what, 'passed check cannot report failing rows')
  }
  if (status === 'failed' && failure_rows === 0) {
    bad(what, 'failed check cannot report zero failing rows')
  }
  if (status !== 'passed' && status !== 'failed' && failure_rows !== null) {
    bad(what, `status ${status} cannot carry failure_rows`)
  }
  if (!EXECUTED_SET.has(status) && completed_at !== null) {
    bad(what, `status ${status} cannot carry completed_at`)
  }
  if (kind === 'runtime_observation') {
    if (status !== 'passed' && status !== 'failed' && status !== 'unavailable') {
      bad(what, `runtime observation cannot have status ${status}`)
    }
    if (failure_rows !== null || completed_at !== null) {
      bad(what, 'runtime observation cannot carry failure_rows or completed_at')
    }
  }
  if (kind === 'publisher_gate' && status !== 'passed' && status !== 'failed' && status !== 'unavailable') {
    bad(what, `publisher gate cannot have status ${status}`)
  }
  if (availability === 'unobserved' && status !== 'unavailable') {
    bad(what, 'unobserved publication cannot report a non-unavailable check status')
  }
  if (availability !== 'retained' && kind !== 'runtime_observation' && status !== 'unavailable') {
    bad(what, `non-retained availability ${availability} cannot report non-runtime check status ${status}`)
  }
}

function parseUniqueObjectIds(v: unknown, what: string): string[] {
  const list = arr(v, what).map((x, i) => objectId(x, `${what}[${i}]`))
  if (list.length === 0) bad(what, 'expected at least one catalog object id')
  if (new Set(list).size !== list.length) bad(what, 'duplicate catalog object ids')
  return list
}

function parseCheckItem(v: unknown, availability: QualityAvailability, what: string): QualityCheckItem {
  const o = obj(v, what)
  exact(o, ['id', 'name', 'dimension', 'kind', 'severity', 'gates_publication', 'objects', 'status', 'failure_rows', 'completed_at'], what)
  const id = checkId(o.id, `${what}.id`)
  const name = str(o.name, `${what}.name`, QUALITY_MAX_NAME)
  const dimension = oneOf(QUALITY_DIMENSIONS, o.dimension, `${what}.dimension`)
  const kind = oneOf(QUALITY_KINDS, o.kind, `${what}.kind`)
  const severity = oneOf(QUALITY_SEVERITIES, o.severity, `${what}.severity`)
  const gates_publication = bool(o.gates_publication, `${what}.gates_publication`)
  if (gates_publication !== (kind !== 'runtime_observation')) {
    bad(what, 'gates_publication disagrees with kind')
  }
  const objects = parseUniqueObjectIds(o.objects, `${what}.objects`)
  const status = oneOf(QUALITY_STATUSES, o.status, `${what}.status`)
  const failure_rows = nint(o.failure_rows, `${what}.failure_rows`)
  const completed_at = nIsoDateTime(o.completed_at, `${what}.completed_at`)

  validateCheckOutcomeRules(kind, status, failure_rows, completed_at, availability, what)

  return { id, name, dimension, kind, severity, gates_publication, objects, status, failure_rows, completed_at }
}

export function parseQualityCheckList(
  v: unknown,
  ask: { filter: QualityChecksFilter; page: number; pageSize: number },
): QualityCheckList {
  const o = obj(v, 'checks')
  exact(
    o,
    ['inventory_digest', 'inventory_origin', 'dataset_version', 'evidence_digest', 'evidence_availability', 'page', 'page_size', 'total_items', 'items'],
    'checks',
  )
  const header = parseHeader(o, 'checks')
  const page = int(o.page, 'checks.page', 1, QUALITY_PAGE_MAX)
  const page_size = int(o.page_size, 'checks.page_size', 1, QUALITY_PAGE_SIZE_MAX)
  if (page !== ask.page || page_size !== ask.pageSize) bad('checks', 'answers a different page than requested')
  const total_items = int(o.total_items, 'checks.total_items', 0, QUALITY_MAX_CHECKS)
  const items = arr(o.items, 'checks.items', ask.pageSize).map((x, i) =>
    parseCheckItem(x, header.evidence_availability, `checks.items[${i}]`),
  )
  const start = (page - 1) * page_size
  const expectedLength = Math.max(0, Math.min(page_size, total_items - start))
  if (items.length !== expectedLength) bad('checks.items', 'item count disagrees with pagination bounds')
  if (!isStrictAscending(items.map((x) => x.id))) bad('checks.items', 'check ids must be unique and sorted')
  for (const item of items) {
    if (
      (ask.filter.dimension && item.dimension !== ask.filter.dimension) ||
      (ask.filter.status && item.status !== ask.filter.status) ||
      (ask.filter.kind && item.kind !== ask.filter.kind) ||
      (ask.filter.object_id && !item.objects.includes(ask.filter.object_id))
    ) {
      bad('checks.items', 'an item does not match the requested filter')
    }
  }
  return { ...header, page, page_size, total_items, items }
}

export function parseCheckDefinition(v: unknown, what: string): QualityCheckDefinition {
  const o = obj(v, what)
  exact(
    o,
    ['id', 'name', 'dimension', 'kind', 'severity', 'gates_publication', 'objects', 'columns', 'definition', 'expected', 'source', 'dbt_name', 'dbt_unique_id'],
    what,
  )
  const id = checkId(o.id, `${what}.id`)
  const name = str(o.name, `${what}.name`, QUALITY_MAX_NAME)
  const dimension = oneOf(QUALITY_DIMENSIONS, o.dimension, `${what}.dimension`)
  const kind = oneOf(QUALITY_KINDS, o.kind, `${what}.kind`)
  const severity = oneOf(QUALITY_SEVERITIES, o.severity, `${what}.severity`)
  const gates_publication = bool(o.gates_publication, `${what}.gates_publication`)
  if (gates_publication !== (kind !== 'runtime_observation')) bad(what, 'gates_publication disagrees with kind')
  const objects = parseUniqueObjectIds(o.objects, `${what}.objects`)
  const columns = arr(o.columns, `${what}.columns`).map((x, i) => str(x, `${what}.columns[${i}]`, QUALITY_MAX_NAME))
  const definition = str(o.definition, `${what}.definition`)
  const expected = str(o.expected, `${what}.expected`)
  const source = oneOf(QUALITY_SOURCES, o.source, `${what}.source`)
  if (source !== EXPECTED_SOURCE[kind]) bad(what, 'source disagrees with kind')

  const isDbt = kind === 'dbt_generic' || kind === 'dbt_singular'
  const dbt_name = nstr(o.dbt_name, `${what}.dbt_name`, QUALITY_MAX_REF)
  const dbt_unique_id = o.dbt_unique_id === null ? null : dbtId(o.dbt_unique_id, `${what}.dbt_unique_id`, 'test.')
  if (isDbt !== (dbt_name !== null) || isDbt !== (dbt_unique_id !== null)) {
    bad(what, 'dbt_name and dbt_unique_id disagree with kind')
  }

  return { id, name, dimension, kind, severity, gates_publication, objects, columns, definition, expected, source, dbt_name, dbt_unique_id }
}

function parseCheckResult(
  v: unknown,
  def: QualityCheckDefinition,
  availability: QualityAvailability,
  what: string,
): QualityCheckResult {
  const o = obj(v, what)
  exact(o, ['check_id', 'status', 'observed', 'failure_rows', 'completed_at', 'evidence_ref', 'reason'], what)
  const cid = checkId(o.check_id, `${what}.check_id`)
  if (cid !== def.id) bad(what, 'result.check_id disagrees with definition.id')
  const status = oneOf(QUALITY_STATUSES, o.status, `${what}.status`)
  const observed = nstr(o.observed, `${what}.observed`)
  const failure_rows = nint(o.failure_rows, `${what}.failure_rows`)
  const completed_at = nIsoDateTime(o.completed_at, `${what}.completed_at`)
  const evidence_ref = nstr(o.evidence_ref, `${what}.evidence_ref`, QUALITY_MAX_REF)
  const reason = nstr(o.reason, `${what}.reason`)

  validateCheckOutcomeRules(def.kind, status, failure_rows, completed_at, availability, what)
  if (status !== 'passed' && status !== 'failed' && observed !== null) {
    bad(what, `status ${status} cannot carry observed text`)
  }

  let expectedRef: string | null = null
  if (def.kind === 'dbt_generic' || def.kind === 'dbt_singular') {
    expectedRef = status === 'passed' || status === 'failed' || status === 'errored' || status === 'skipped' ? def.dbt_unique_id : null
  } else if (def.kind === 'publisher_gate') {
    expectedRef = status === 'passed' || status === 'failed' ? QUALITY_PUBLISHER_REF : null
  }
  if (evidence_ref !== expectedRef) {
    bad(`${what}.evidence_ref`, 'evidence_ref disagrees with declared check kind and status')
  }

  return { check_id: cid, status, observed, failure_rows, completed_at, evidence_ref, reason }
}

export function parseQualityCheckDetail(v: unknown, requestedCheckId: string): QualityCheckDetail {
  const o = obj(v, 'check')
  exact(
    o,
    ['inventory_digest', 'inventory_origin', 'dataset_version', 'evidence_digest', 'evidence_availability', 'definition', 'result'],
    'check',
  )
  const header = parseHeader(o, 'check')
  const definition = parseCheckDefinition(o.definition, 'check.definition')
  if (definition.id !== requestedCheckId) bad('check', 'answers a different check than requested')
  const result = parseCheckResult(o.result, definition, header.evidence_availability, 'check.result')
  return { ...header, definition, result }
}

function parseIdentity(v: unknown, pub: QualityPublication, what: string): QualityIdentity {
  const o = obj(v, what)
  exact(
    o,
    [
      'dataset_version',
      'source',
      'archive_sha256',
      'definitions_revision',
      'batch_id',
      'invocation_id',
      'dbt_version',
      'generated_at',
      'invocation_started_at',
      'schema_version',
      'inventory_digest',
    ],
    what,
  )
  const source = oneOf(QUALITY_DATASET_SOURCES, o.source, `${what}.source`)
  const archive_sha256 = sha256(o.archive_sha256, `${what}.archive_sha256`)
  const definitions_revision = sha256(o.definitions_revision, `${what}.definitions_revision`)
  const dataset_version = str(o.dataset_version, `${what}.dataset_version`)
  if (dataset_version !== `${source}-${archive_sha256}-${definitions_revision}`) {
    bad(what, 'dataset_version disagrees with source, archive_sha256 and definitions_revision')
  }
  const batch_id = int(o.batch_id, `${what}.batch_id`, 1)
  const invocation_id = invocationId(o.invocation_id, `${what}.invocation_id`)
  const dbt_version = dbtVersion(o.dbt_version, `${what}.dbt_version`)
  const generated_at = isoDateTime(o.generated_at, `${what}.generated_at`)
  const invocation_started_at = nIsoDateTime(o.invocation_started_at, `${what}.invocation_started_at`)
  const schema_version = str(o.schema_version, `${what}.schema_version`, 64)
  if (schema_version !== QUALITY_SCHEMA_VERSION) bad(`${what}.schema_version`, `unsupported schema version ${schema_version}`)
  const inventory_digest = sha256(o.inventory_digest, `${what}.inventory_digest`)

  if (pub.dataset === null || dataset_version !== pub.dataset.dataset_version || source !== pub.dataset.source) {
    bad(what, 'identity disagrees with publication.dataset')
  }
  if (invocation_id !== pub.evidence.invocation_id) {
    bad(what, 'identity.invocation_id disagrees with publication.evidence.invocation_id')
  }

  return {
    dataset_version,
    source,
    archive_sha256,
    definitions_revision,
    batch_id,
    invocation_id,
    dbt_version,
    generated_at,
    invocation_started_at,
    schema_version,
    inventory_digest,
  }
}

function parseModelExecution(v: unknown, what: string): QualityModelExecution {
  const o = obj(v, what)
  exact(o, ['object_id', 'status', 'completed_at', 'evidence_ref'], what)
  const oid = objectId(o.object_id, `${what}.object_id`)
  const layer = oid.split('.')[0]
  if (layer !== 'silver' && layer !== 'gold') bad(`${what}.object_id`, 'model object_id must be in silver or gold')
  const status = oneOf(QUALITY_MODEL_STATUSES, o.status, `${what}.status`)
  const completed_at = nIsoDateTime(o.completed_at, `${what}.completed_at`)
  const evidence_ref = o.evidence_ref === null ? null : dbtId(o.evidence_ref, `${what}.evidence_ref`, 'model.')
  if ((status === 'not_executed') !== (evidence_ref === null)) {
    bad(what, 'evidence_ref disagrees with model status')
  }
  if (status === 'not_executed' && completed_at !== null) {
    bad(what, 'not_executed model cannot carry completed_at')
  }
  return { object_id: oid, status, completed_at, evidence_ref }
}

function parseReconciliationRow(v: unknown, what: string): QualityReconciliationRow {
  const o = obj(v, what)
  exact(o, ['source_file', 'ledger_rows', 'bronze_rows', 'retained_rows', 'reconciled'], what)
  const file = str(o.source_file, `${what}.source_file`, QUALITY_ID_MAX)
  if (!QUALITY_SOURCE_FILE.test(file) || !SOURCE_FILE_SET.has(file)) {
    bad(`${what}.source_file`, 'unknown or malformed source_file')
  }
  const ledger_rows = int(o.ledger_rows, `${what}.ledger_rows`)
  const bronze_rows = int(o.bronze_rows, `${what}.bronze_rows`)
  const retained_rows = int(o.retained_rows, `${what}.retained_rows`)
  const reconciled = bool(o.reconciled, `${what}.reconciled`)
  if (reconciled && !(ledger_rows === bronze_rows && bronze_rows === retained_rows)) {
    bad(what, 'reconciled row cannot have unequal ledger, bronze and retained counts')
  }
  return { source_file: file as QualitySourceFile, ledger_rows, bronze_rows, retained_rows, reconciled }
}

function parseReconciliationTotals(v: unknown, rows: readonly QualityReconciliationRow[], what: string): QualityReconciliationTotals {
  const o = obj(v, what)
  exact(o, ['files', 'reconciled_files', 'ledger_rows', 'bronze_rows', 'retained_rows'], what)
  const files = int(o.files, `${what}.files`, 0, QUALITY_SOURCE_FILES.length)
  const reconciled_files = int(o.reconciled_files, `${what}.reconciled_files`, 0, files)
  const ledger_rows = int(o.ledger_rows, `${what}.ledger_rows`)
  const bronze_rows = int(o.bronze_rows, `${what}.bronze_rows`)
  const retained_rows = int(o.retained_rows, `${what}.retained_rows`)

  let expectedReconciled = 0
  let expectedLedger = 0
  let expectedBronze = 0
  let expectedRetained = 0
  for (const r of rows) {
    if (r.reconciled) expectedReconciled += 1
    expectedLedger = safeAdd(expectedLedger, r.ledger_rows, `${what}.ledger_rows`)
    expectedBronze = safeAdd(expectedBronze, r.bronze_rows, `${what}.bronze_rows`)
    expectedRetained = safeAdd(expectedRetained, r.retained_rows, `${what}.retained_rows`)
  }
  if (
    files !== rows.length ||
    reconciled_files !== expectedReconciled ||
    ledger_rows !== expectedLedger ||
    bronze_rows !== expectedBronze ||
    retained_rows !== expectedRetained
  ) {
    bad(what, 'reconciliation_totals disagree with reconciliation rows')
  }

  return { files, reconciled_files, ledger_rows, bronze_rows, retained_rows }
}

export function parseQualityEvidence(v: unknown): QualityEvidence {
  const o = obj(v, 'evidence')
  exact(o, ['publication', 'identity', 'models', 'reconciliation', 'reconciliation_totals'], 'evidence')
  const publication = parsePublication(o.publication, 'evidence.publication')

  if (publication.evidence.availability !== 'retained') {
    if (o.identity !== null || o.reconciliation_totals !== null) {
      bad('evidence', 'non-retained evidence must have null identity and reconciliation_totals')
    }
    if (arr(o.models, 'evidence.models').length !== 0 || arr(o.reconciliation, 'evidence.reconciliation').length !== 0) {
      bad('evidence', 'non-retained evidence must have empty models and reconciliation lists')
    }
    return { publication, identity: null, models: [], reconciliation: [], reconciliation_totals: null }
  }

  if (o.identity === null || o.reconciliation_totals === null) {
    bad('evidence', 'retained evidence must carry identity and reconciliation_totals')
  }
  const identity = parseIdentity(o.identity, publication, 'evidence.identity')
  const rawModels = arr(o.models, 'evidence.models', QUALITY_MAX_MODELS)
  if (rawModels.length === 0) bad('evidence.models', 'retained evidence must include at least one model execution')
  const models = rawModels.map((x, i) => parseModelExecution(x, `evidence.models[${i}]`))
  if (!isStrictAscending(models.map((m) => m.object_id))) {
    bad('evidence.models', 'model object_ids must be unique and sorted')
  }
  if (publication.evidence.completeness === 'complete' && models.some((m) => m.status !== 'success')) {
    bad('evidence.models', 'complete evidence requires every model execution to have status success')
  }

  const reconciliation = arr(o.reconciliation, 'evidence.reconciliation', QUALITY_SOURCE_FILES.length).map((x, i) =>
    parseReconciliationRow(x, `evidence.reconciliation[${i}]`),
  )
  if (!isStrictAscending(reconciliation.map((r) => r.source_file))) {
    bad('evidence.reconciliation', 'reconciliation source_files must be unique and sorted')
  }
  const reconciliation_totals = parseReconciliationTotals(o.reconciliation_totals, reconciliation, 'evidence.reconciliation_totals')

  return { publication, identity, models, reconciliation, reconciliation_totals }
}

function parseModelDefinition(v: unknown, what: string): QualityModelDefinition {
  const o = obj(v, what)
  exact(o, ['object_id', 'unique_id'], what)
  const oid = objectId(o.object_id, `${what}.object_id`)
  const layer = oid.split('.')[0]
  if (layer !== 'silver' && layer !== 'gold') bad(`${what}.object_id`, 'model object_id must be in silver or gold')
  const unique_id = dbtId(o.unique_id, `${what}.unique_id`, 'model.')
  return { object_id: oid, unique_id }
}

/** Validates a build-time or publication quality inventory JSON document (`warehouse/quality_inventory.json`). */
export function parseQualityInventory(v: unknown): QualityInventory {
  const o = obj(v, 'inventory')
  exact(o, ['schema_version', 'checks', 'models', 'inventory_digest'], 'inventory')
  const schema_version = str(o.schema_version, 'inventory.schema_version', 64)
  if (schema_version !== QUALITY_SCHEMA_VERSION) bad('inventory.schema_version', `unsupported schema version ${schema_version}`)
  const inventory_digest = sha256(o.inventory_digest, 'inventory.inventory_digest')

  const rawChecks = arr(o.checks, 'inventory.checks', QUALITY_MAX_CHECKS)
  if (rawChecks.length === 0) bad('inventory.checks', 'expected at least one check')
  const checks = rawChecks.map((x, i) => parseCheckDefinition(x, `inventory.checks[${i}]`))
  if (!isStrictAscending(checks.map((c) => c.id))) bad('inventory.checks', 'check ids must be unique and sorted')
  const dbtNames = checks.map((c) => c.dbt_name).filter((x): x is string => x !== null)
  const dbtUids = checks.map((c) => c.dbt_unique_id).filter((x): x is string => x !== null)
  if (new Set(dbtNames).size !== dbtNames.length || new Set(dbtUids).size !== dbtUids.length) {
    bad('inventory.checks', 'duplicate dbt_name or dbt_unique_id')
  }

  const rawModels = arr(o.models, 'inventory.models', QUALITY_MAX_MODELS)
  if (rawModels.length === 0) bad('inventory.models', 'expected at least one model')
  const models = rawModels.map((x, i) => parseModelDefinition(x, `inventory.models[${i}]`))
  if (!isStrictAscending(models.map((m) => m.object_id))) bad('inventory.models', 'model object_ids must be unique and sorted')
  if (new Set(models.map((m) => m.unique_id)).size !== models.length) bad('inventory.models', 'duplicate model unique_id')

  return { schema_version, checks, models, inventory_digest }
}

/** Extracts only the publication snapshot identity fields actually present on a validated Quality response. */
export function snapshotIdentityOf(
  res: QualitySummary | QualityCheckList | QualityCheckDetail | QualityEvidence,
): QualitySnapshotIdentity {
  if ('publication' in res) {
    const pub = res.publication
    if ('inventory_digest' in res) {
      return {
        dataset_version: pub.dataset?.dataset_version ?? null,
        evidence_digest: pub.evidence.evidence_digest,
        evidence_availability: pub.evidence.availability,
        inventory_digest: res.inventory_digest,
        inventory_origin: res.inventory_origin,
        published_at: pub.dataset?.published_at ?? null,
        invocation_id: pub.evidence.invocation_id,
        rejection_code: pub.evidence.rejection_code,
      }
    }
    return {
      dataset_version: pub.dataset?.dataset_version ?? null,
      evidence_digest: pub.evidence.evidence_digest,
      evidence_availability: pub.evidence.availability,
      ...(res.identity !== null ? { inventory_digest: res.identity.inventory_digest } : {}),
      published_at: pub.dataset?.published_at ?? null,
      invocation_id: pub.evidence.invocation_id,
      rejection_code: pub.evidence.rejection_code,
    }
  }
  return {
    dataset_version: res.dataset_version,
    evidence_digest: res.evidence_digest,
    evidence_availability: res.evidence_availability,
    inventory_digest: res.inventory_digest,
    inventory_origin: res.inventory_origin,
  }
}

export type SnapshotStatus = 'agreement' | 'disagreement' | 'unknown'
export type SnapshotDisagreementKind =
  | 'publication_drift'
  | 'availability_change'
  | 'evidence_drift'
  | 'inventory_drift'

export type SnapshotComparison =
  | { status: 'agreement'; comparedFields: string[] }
  | { status: 'disagreement'; kind: SnapshotDisagreementKind; fields: string[]; reason: string }
  | { status: 'unknown'; reason: string }

/**
 * Canonical three-state snapshot identity comparison across Quality endpoints.
 * Compares only fields actually present on both endpoints, preserving microsecond timestamp accuracy
 * via `instantMicros`.
 *
 * - An absent or invalid timestamp never masks a confirmed disagreement in another comparable field.
 * - Missing (`undefined`, `null`, or empty) identity fields are never treated as equal values.
 * - `agreement` requires matching non-empty `dataset_version` plus at least one matched publication-instance
 *   discriminator (`published_at` microsecond instant on both endpoints, or a non-null `evidence_digest`
 *   on both endpoints), with no missing/invalid required fields and no disagreements. Matching dataset
 *   content (`dataset_version`) alone never proves publication-instance equality.
 * - Insufficient comparable identity evidence yields `unknown`, never `agreement` or confirmed drift.
 */
export function compareQualitySnapshots(
  a: QualitySnapshotIdentity | undefined,
  b: QualitySnapshotIdentity | undefined,
): SnapshotComparison {
  if (!a || !b) {
    return { status: 'unknown', reason: 'Both responses must be loaded before their snapshots can be compared.' }
  }

  const aMissingVersion = a.dataset_version === null || a.dataset_version.length === 0
  const bMissingVersion = b.dataset_version === null || b.dataset_version.length === 0

  // If publication observation or dataset_version is missing/empty on either side, still detect confirmed
  // inventory_digest drift, but never treat missing/empty identity as agreement or publication drift.
  if (aMissingVersion || bMissingVersion) {
    if (a.inventory_digest !== undefined && b.inventory_digest !== undefined && a.inventory_digest !== b.inventory_digest) {
      return {
        status: 'disagreement',
        kind: 'inventory_drift',
        fields: ['inventory_digest'],
        reason: 'The responses were built against different quality inventories.',
      }
    }
    return {
      status: 'unknown',
      reason:
        aMissingVersion && bMissingVersion
          ? 'Neither response observed a valid dataset version, so snapshot agreement cannot be established.'
          : 'One response did not observe a valid dataset version, so publication identity cannot be confirmed.',
    }
  }

  const comparedFields: string[] = ['dataset_version']
  if (a.dataset_version !== b.dataset_version) {
    return {
      status: 'disagreement',
      kind: 'publication_drift',
      fields: ['dataset_version'],
      reason: 'The responses observed different dataset versions.',
    }
  }

  let matchedInstanceViaTimestamp = false
  let timestampIncompleteReason: string | undefined
  if (a.published_at !== undefined && b.published_at !== undefined) {
    if (a.published_at === null || b.published_at === null) {
      timestampIncompleteReason = 'A publication timestamp is missing, so snapshot agreement cannot be confirmed.'
    } else {
      const ma = instantMicros(a.published_at)
      const mb = instantMicros(b.published_at)
      if (ma === undefined || mb === undefined) {
        timestampIncompleteReason = 'A publication timestamp is not a valid RFC 3339 instant.'
      } else if (ma !== mb) {
        return {
          status: 'disagreement',
          kind: 'publication_drift',
          fields: ['published_at'],
          reason: 'The responses share dataset_version but were published at different microsecond instants.',
        }
      } else {
        matchedInstanceViaTimestamp = true
        comparedFields.push('published_at')
      }
    }
  }

  comparedFields.push('evidence_availability')
  if (a.evidence_availability !== b.evidence_availability) {
    return {
      status: 'disagreement',
      kind: 'availability_change',
      fields: ['evidence_availability'],
      reason: `Same published dataset, but evidence availability changed (${a.evidence_availability} vs ${b.evidence_availability}).`,
    }
  }

  if (a.rejection_code !== undefined && b.rejection_code !== undefined) {
    if (a.rejection_code !== b.rejection_code) {
      return {
        status: 'disagreement',
        kind: 'availability_change',
        fields: ['rejection_code'],
        reason: 'Same published dataset and availability, but the evidence rejection code changed.',
      }
    }
    if (a.rejection_code !== null) comparedFields.push('rejection_code')
  }

  let matchedInstanceViaDigest = false
  let missingEvidenceReason: string | undefined
  const evidenceDriftFields: string[] = []

  if (a.evidence_digest !== null && b.evidence_digest !== null) {
    if (a.evidence_digest !== b.evidence_digest) {
      evidenceDriftFields.push('evidence_digest')
    } else {
      matchedInstanceViaDigest = true
      comparedFields.push('evidence_digest')
    }
  } else if (a.evidence_digest !== b.evidence_digest || a.evidence_availability === 'retained') {
    missingEvidenceReason = 'Retained evidence digest is missing on one side, so snapshot agreement cannot be confirmed.'
  }

  if (a.invocation_id !== undefined && b.invocation_id !== undefined) {
    if (a.invocation_id !== null && b.invocation_id !== null) {
      if (a.invocation_id !== b.invocation_id) {
        evidenceDriftFields.push('invocation_id')
      } else {
        comparedFields.push('invocation_id')
      }
    } else if (a.invocation_id !== b.invocation_id || a.evidence_availability === 'retained') {
      missingEvidenceReason ??= 'Retained invocation_id is missing on one side, so snapshot agreement cannot be confirmed.'
    }
  }

  if (evidenceDriftFields.length > 0) {
    return {
      status: 'disagreement',
      kind: 'evidence_drift',
      fields: evidenceDriftFields,
      reason: 'Same published dataset and availability, but the retained evidence identity changed.',
    }
  }

  const inventoryDriftFields: string[] = []
  if (a.inventory_digest !== undefined && b.inventory_digest !== undefined) {
    if (a.inventory_digest !== b.inventory_digest) inventoryDriftFields.push('inventory_digest')
    else comparedFields.push('inventory_digest')
  }
  if (a.inventory_origin !== undefined && b.inventory_origin !== undefined) {
    if (a.inventory_origin !== b.inventory_origin) inventoryDriftFields.push('inventory_origin')
    else comparedFields.push('inventory_origin')
  }
  if (inventoryDriftFields.length > 0) {
    return {
      status: 'disagreement',
      kind: 'inventory_drift',
      fields: inventoryDriftFields,
      reason: 'Same published dataset, but the active quality inventory changed.',
    }
  }

  if (timestampIncompleteReason) {
    return { status: 'unknown', reason: timestampIncompleteReason }
  }
  if (missingEvidenceReason) {
    return { status: 'unknown', reason: missingEvidenceReason }
  }
  if (!matchedInstanceViaTimestamp && !matchedInstanceViaDigest) {
    return {
      status: 'unknown',
      reason:
        'Responses share dataset_version, but neither published_at on both endpoints nor a retained evidence_digest is available to rule out same-version republication.',
    }
  }

  return { status: 'agreement', comparedFields }
}

/** Convenience boolean predicate backed by `compareQualitySnapshots`: true only on confirmed publication-instance agreement. */
export const sameQualitySnapshot = (a: QualitySnapshotIdentity, b: QualitySnapshotIdentity): boolean =>
  compareQualitySnapshots(a, b).status === 'agreement'

/** Whether validated retained evidence is attached to this publication (distinct from completeness and pass outcome). */
export const hasRetainedEvidence = (pub: QualityPublication): boolean => pub.evidence.availability === 'retained'

/** Whether retained evidence recorded verdicts for every declared retained check and model (does not imply runtime checks passed). */
export const hasCompleteRetainedEvidence = (pub: QualityPublication): boolean =>
  pub.evidence.availability === 'retained' && pub.evidence.completeness === 'complete'

/**
 * Whether the model-execution and 9-file source-reconciliation portion visible on `GET /api/v1/quality/evidence`
 * is retained, complete, and passing. Note: `/evidence` does not carry gating dbt/publisher check verdicts, so
 * this helper alone cannot establish full publication eligibility (which also requires all gating checks to pass).
 */
export const isPublicationEligibleEvidence = (ev: QualityEvidence): boolean =>
  ev.publication.evidence.availability === 'retained' &&
  ev.publication.evidence.completeness === 'complete' &&
  ev.identity !== null &&
  ev.models.length > 0 &&
  ev.models.every((m) => m.status === 'success') &&
  ev.reconciliation.length === QUALITY_SOURCE_FILES.length &&
  ev.reconciliation.every((r) => r.reconciled)

/** Whether every declared check in the summary (retained and runtime) has status `passed`. */
export const allDeclaredChecksPassed = (summary: QualitySummary): boolean =>
  summary.declared > 0 && summary.by_status.passed === summary.declared

/** Wraps a raw Quality transport so every response is runtime-validated and bound to its request. */
export function validatedQuality(raw: QualityTransport): QualityApi {
  return {
    getSummary: async (signal) => parseQualitySummary(await raw.getSummary(signal)),
    listChecks: async (filter, page, pageSize, signal) =>
      parseQualityCheckList(await raw.listChecks(filter, page, pageSize, signal), { filter, page, pageSize }),
    getCheck: async (id, signal) => parseQualityCheckDetail(await raw.getCheck(id, signal), id),
    getEvidence: async (signal) => parseQualityEvidence(await raw.getEvidence(signal)),
  }
}
