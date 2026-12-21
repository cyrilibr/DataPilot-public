import { instantMicros, isDate, sameInstant } from '../lib/dates'
import { ApiError } from './errors'
import {
  OPERATIONS_ACTIVE_SUPERVISION_STATES,
  OPERATIONS_ATTEMPT_RESULTS,
  OPERATIONS_ATTEMPT_STATES,
  OPERATIONS_ATTRIBUTIONS,
  OPERATIONS_CHECK_STATUSES,
  OPERATIONS_COMPLETENESS,
  OPERATIONS_COPILOT_STATES,
  OPERATIONS_DATABASE_STATES,
  OPERATIONS_DBT_MODEL_STATUSES,
  OPERATIONS_ERROR_CLASSES,
  OPERATIONS_ERROR_CODES,
  OPERATIONS_EVIDENCE_AVAILABILITIES,
  OPERATIONS_EXECUTED_CHECK_STATUSES,
  OPERATIONS_GRACE_SECONDS,
  OPERATIONS_INGEST_MAX_ATTEMPTS,
  OPERATIONS_LAB_STATES,
  OPERATIONS_LEDGER_REASONS,
  OPERATIONS_LEDGER_STATES,
  OPERATIONS_MAX_ATTEMPTS_PER_RUN,
  OPERATIONS_MAX_COUNT,
  OPERATIONS_MAX_RUN_ID,
  OPERATIONS_MAX_STRING,
  OPERATIONS_OPTIONAL_COMPONENT_STATES,
  OPERATIONS_OUTCOMES,
  OPERATIONS_PUBLICATION_CHECK_STATES,
  OPERATIONS_PUBLICATION_REASONS,
  OPERATIONS_PUBLISH_ATTEMPTS,
  OPERATIONS_PUBLISH_MAX_ATTEMPTS,
  OPERATIONS_READINESS_STATUSES,
  OPERATIONS_RESPONSE_MAX_RUNS,
  OPERATIONS_RUN_STATES,
  OPERATIONS_SOURCES,
  OPERATIONS_STAGES,
  OPERATIONS_SUPERVISION_STATES,
  OPERATIONS_WINDOW_MAX_RUNS,
  type OperationsActiveRun,
  type OperationsApi,
  type OperationsAttempt,
  type OperationsCheckCoverage,
  type OperationsCheckStatusCounts,
  type OperationsChecksStatus,
  type OperationsComponents,
  type OperationsCoverageDates,
  type OperationsCurrentPublication,
  type OperationsDbtEvidence,
  type OperationsDbtLastRun,
  type OperationsDbtModelCounts,
  type OperationsEpistemicState,
  type OperationsErrorBody,
  type OperationsEvidenceAvailability,
  type OperationsEvidenceLegend,
  type OperationsHealth,
  type OperationsOrchestrationDetail,
  type OperationsOrchestrationSummary,
  type OperationsPipeline,
  type OperationsPublication,
  type OperationsPublicationComparison,
  type OperationsPublicationIdentity,
  type OperationsReadiness,
  type OperationsRun,
  type OperationsRunPublication,
  type OperationsRunState,
  type OperationsSupervision,
  type OperationsTotals,
  type OperationsTransport,
  type OperationsWindow,
} from './operations-types'

// Runtime validation for the two DP-06E Phase 1 Operations endpoints (/api/v1/operations/health and
// /api/v1/operations/pipeline). Every schema uses `additionalProperties: false`, so missing or unexpected
// fields (including withheld process/HTTP/internal-ledger fields) become BAD_RESPONSE.
//
// Each section carries its own `observed_at` from its backend cache (5 s light, 30 s heavy, 5 s orchestration);
// validators preserve independent observation instants and never merge separate caches or routes into an atomic view.

const responseRequestIds = new WeakMap<object, string>()

/**
 * Associates an HTTP `X-Request-ID` header with a parsed Operations 200 JSON object without mutating it,
 * so schema/invariant validation failures preserve the response request ID in `BAD_RESPONSE`.
 */
export function recordOperationsResponseRequestId(body: object, requestId: string | undefined): void {
  const trimmed = requestId?.trim()
  if (trimmed) responseRequestIds.set(body, trimmed)
}

function withRecordedRequestId<T>(v: unknown, parse: (value: unknown) => T): T {
  try {
    return parse(v)
  } catch (e) {
    if (e instanceof ApiError && e.code === 'BAD_RESPONSE' && !e.requestId && v !== null && typeof v === 'object') {
      const requestId = responseRequestIds.get(v)
      if (requestId) throw new ApiError(e.status, e.code, e.message, requestId)
    }
    throw e
  }
}

function bad(what: string, why: string): never {
  throw new ApiError(200, 'BAD_RESPONSE', `The API returned unexpected operations data (${what}: ${why}). Try again, or contact support.`)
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

const str = (v: unknown, what: string, max: number = OPERATIONS_MAX_STRING): string =>
  typeof v === 'string' && v.length > 0 && v.length <= max ? v : bad(what, `expected text of 1..${max} characters`)

const nstr = (v: unknown, what: string, max: number = OPERATIONS_MAX_STRING): string | null =>
  v === null ? null : str(v, what, max)

const bool = (v: unknown, what: string): boolean =>
  typeof v === 'boolean' ? v : bad(what, 'expected true or false')

const nbool = (v: unknown, what: string): boolean | null =>
  v === null ? null : bool(v, what)

const int = (v: unknown, what: string, lo = 0, hi = OPERATIONS_MAX_COUNT): number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= lo && v <= hi ? v : bad(what, `expected an integer from ${lo} to ${hi}`)

const nint = (v: unknown, what: string, lo = 0, hi = OPERATIONS_MAX_COUNT): number | null =>
  v === null ? null : int(v, what, lo, hi)

const nonNegNum = (v: unknown, what: string): number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : bad(what, 'expected a non-negative finite number')

const nNonNegNum = (v: unknown, what: string): number | null =>
  v === null ? null : nonNegNum(v, what)

const oneOf = <T extends string>(set: readonly T[], v: unknown, what: string): T =>
  set.includes(v as T) ? (v as T) : bad(what, 'unknown value')

const nOneOf = <T extends string>(set: readonly T[], v: unknown, what: string): T | null =>
  v === null ? null : oneOf(set, v, what)

const isoDate = (v: unknown, what: string): string =>
  typeof v === 'string' && isDate(v) ? v : bad(what, 'expected a valid YYYY-MM-DD date')

const isoDateTime = (v: unknown, what: string): string =>
  instantMicros(v) !== undefined ? (v as string) : bad(what, 'expected an RFC 3339 timestamp with a time zone')

const nIsoDateTime = (v: unknown, what: string): string | null =>
  v === null ? null : isoDateTime(v, what)

const WITHHELD_EVIDENCE_AVAILABILITIES: ReadonlySet<OperationsEvidenceAvailability> = new Set([
  'inventory_unavailable',
  'unobserved',
  'publication_unobserved',
  'publication_changed',
])

const TIED_ATTRIBUTIONS: ReadonlySet<OperationsCurrentPublication['attribution']> = new Set([
  'attributed',
  'unattributed',
  'outside_window',
])

const IS_CURRENT_WITHHELD_ATTRIBUTIONS: ReadonlySet<OperationsCurrentPublication['attribution']> = new Set([
  'unobserved',
  'publication_changed',
])

function safeAdd(a: number, b: number, what: string): number {
  const total = a + b
  if (!Number.isSafeInteger(total) || total > OPERATIONS_MAX_COUNT) bad(what, 'sum exceeds safe integer bound')
  return total
}

function expectedAwaitingRecovery(
  state: OperationsRunState,
  supervision: OperationsSupervision,
  elapsedSeconds: number | null,
): boolean | null {
  if (state !== 'running' || supervision === 'held') return false
  if (supervision === 'not_held' && elapsedSeconds !== null && elapsedSeconds >= OPERATIONS_GRACE_SECONDS) return true
  return null
}

function parseEvidenceLegend(v: unknown, what: string): OperationsEvidenceLegend {
  const o = obj(v, what)
  exact(o, ['observed', 'historical', 'unavailable'], what)
  return {
    observed: str(o.observed, `${what}.observed`),
    historical: str(o.historical, `${what}.historical`),
    unavailable: str(o.unavailable, `${what}.unavailable`),
  }
}

function parseReadiness(v: unknown, what: string): OperationsReadiness {
  const o = obj(v, what)
  exact(o, ['evidence', 'observed_at', 'status', 'checks', 'optional'], what)
  const evidence = oneOf(['observed'] as const, o.evidence, `${what}.evidence`)
  const observed_at = isoDateTime(o.observed_at, `${what}.observed_at`)
  const status = oneOf(OPERATIONS_READINESS_STATUSES, o.status, `${what}.status`)

  const checksObj = obj(o.checks, `${what}.checks`)
  exact(checksObj, ['database', 'publication'], `${what}.checks`)
  const checks = {
    database: oneOf(OPERATIONS_DATABASE_STATES, checksObj.database, `${what}.checks.database`),
    publication: oneOf(OPERATIONS_PUBLICATION_CHECK_STATES, checksObj.publication, `${what}.checks.publication`),
  }

  const optionalObj = obj(o.optional, `${what}.optional`)
  exact(optionalObj, ['catalog', 'quality_inventory'], `${what}.optional`)
  const optional = {
    catalog: oneOf(OPERATIONS_OPTIONAL_COMPONENT_STATES, optionalObj.catalog, `${what}.optional.catalog`),
    quality_inventory: oneOf(
      OPERATIONS_OPTIONAL_COMPONENT_STATES,
      optionalObj.quality_inventory,
      `${what}.optional.quality_inventory`,
    ),
  }

  if (checks.database === 'failed' && checks.publication !== 'unknown') {
    bad(`${what}.checks`, 'failed database probe must report unknown publication state')
  }
  const expectedStatus =
    checks.database !== 'ok' || checks.publication !== 'observed'
      ? 'not_ready'
      : optional.catalog === 'unavailable' || optional.quality_inventory === 'unavailable'
        ? 'degraded'
        : 'ready'
  if (status !== expectedStatus) {
    bad(`${what}.status`, `disagrees with checks and optional components (expected ${expectedStatus})`)
  }

  return { evidence, observed_at, status, checks, optional }
}

function parseCoverageDates(v: unknown, what: string): OperationsCoverageDates {
  const o = obj(v, what)
  exact(o, ['start_date', 'end_date'], what)
  return {
    start_date: isoDate(o.start_date, `${what}.start_date`),
    end_date: isoDate(o.end_date, `${what}.end_date`),
  }
}

function parsePublication(v: unknown, what: string): OperationsPublication {
  const o = obj(v, what)
  exact(
    o,
    ['evidence', 'observed_at', 'dataset_version', 'source', 'published_at', 'published_age_seconds', 'coverage', 'reason', 'note'],
    what,
  )
  const evidence = oneOf(['observed', 'unavailable'] as const, o.evidence, `${what}.evidence`)
  const observed_at = isoDateTime(o.observed_at, `${what}.observed_at`)
  const dataset_version = nstr(o.dataset_version, `${what}.dataset_version`)
  const source = nstr(o.source, `${what}.source`, 200)
  const published_at = nIsoDateTime(o.published_at, `${what}.published_at`)
  const published_age_seconds = nint(o.published_age_seconds, `${what}.published_age_seconds`)
  const coverage = o.coverage === null ? null : parseCoverageDates(o.coverage, `${what}.coverage`)
  const reason = nOneOf(OPERATIONS_PUBLICATION_REASONS, o.reason, `${what}.reason`)
  const note = str(o.note, `${what}.note`)

  if (evidence === 'observed') {
    if (
      dataset_version === null ||
      source === null ||
      published_at === null ||
      published_age_seconds === null ||
      coverage === null
    ) {
      bad(what, 'observed publication must carry dataset_version, source, published_at, published_age_seconds and coverage')
    }
    if (reason !== null) bad(`${what}.reason`, 'observed publication cannot carry an unavailability reason')
  } else {
    if (
      dataset_version !== null ||
      source !== null ||
      published_at !== null ||
      published_age_seconds !== null ||
      coverage !== null
    ) {
      bad(what, 'unavailable publication cannot carry observed publication fields')
    }
    if (reason === null) bad(`${what}.reason`, 'unavailable publication requires a reason')
  }

  return { evidence, observed_at, dataset_version, source, published_at, published_age_seconds, coverage, reason, note }
}

function parseComponents(v: unknown, what: string): OperationsComponents {
  const o = obj(v, what)
  exact(o, ['observed_at', 'catalog', 'quality_inventory', 'forecasting_lab', 'copilot'], what)
  return {
    observed_at: isoDateTime(o.observed_at, `${what}.observed_at`),
    catalog: oneOf(OPERATIONS_OPTIONAL_COMPONENT_STATES, o.catalog, `${what}.catalog`),
    quality_inventory: oneOf(OPERATIONS_OPTIONAL_COMPONENT_STATES, o.quality_inventory, `${what}.quality_inventory`),
    forecasting_lab: oneOf(OPERATIONS_LAB_STATES, o.forecasting_lab, `${what}.forecasting_lab`),
    copilot: oneOf(OPERATIONS_COPILOT_STATES, o.copilot, `${what}.copilot`),
  }
}

function parseCheckStatusCounts(v: unknown, what: string): OperationsCheckStatusCounts {
  const o = obj(v, what)
  exact(o, OPERATIONS_CHECK_STATUSES, what)
  return {
    passed: int(o.passed, `${what}.passed`),
    failed: int(o.failed, `${what}.failed`),
    errored: int(o.errored, `${what}.errored`),
    skipped: int(o.skipped, `${what}.skipped`),
    not_executed: int(o.not_executed, `${what}.not_executed`),
    unavailable: int(o.unavailable, `${what}.unavailable`),
  }
}

function parseCheckCoverage(v: unknown, what: string): OperationsCheckCoverage {
  const o = obj(v, what)
  exact(o, ['executed', 'declared'], what)
  return {
    executed: int(o.executed, `${what}.executed`),
    declared: int(o.declared, `${what}.declared`),
  }
}

function parseChecksStatus(v: unknown, what: string, publication: OperationsPublication): OperationsChecksStatus {
  const o = obj(v, what)
  exact(o, ['evidence', 'observed_at', 'availability', 'dataset_version', 'declared', 'by_status', 'coverage', 'note'], what)
  const evidence = oneOf(['historical', 'unavailable'] as const, o.evidence, `${what}.evidence`)
  const observed_at = isoDateTime(o.observed_at, `${what}.observed_at`)
  const availability = oneOf(OPERATIONS_EVIDENCE_AVAILABILITIES, o.availability, `${what}.availability`)
  const dataset_version = nstr(o.dataset_version, `${what}.dataset_version`)
  const declared = nint(o.declared, `${what}.declared`)
  const by_status = o.by_status === null ? null : parseCheckStatusCounts(o.by_status, `${what}.by_status`)
  const coverage = o.coverage === null ? null : parseCheckCoverage(o.coverage, `${what}.coverage`)
  const note = str(o.note, `${what}.note`)

  if ((evidence === 'historical') !== (availability === 'retained')) {
    bad(what, 'evidence must be historical if and only if availability is retained')
  }
  const hasSummary = declared !== null
  if ((by_status !== null) !== hasSummary || (coverage !== null) !== hasSummary) {
    bad(what, 'declared, by_status and coverage must be present or null together')
  }
  if (availability === 'retained' && (!hasSummary || dataset_version === null)) {
    bad(what, 'retained quality status must include dataset_version and check counts')
  }
  if (WITHHELD_EVIDENCE_AVAILABILITIES.has(availability) && (hasSummary || dataset_version !== null)) {
    bad(what, `${availability} quality status must withhold dataset_version and check counts`)
  }
  if (hasSummary && dataset_version === null) {
    bad(what, 'check counts cannot be present without a matched dataset_version')
  }
  if (dataset_version !== null) {
    if (publication.evidence !== 'observed' || dataset_version !== publication.dataset_version) {
      bad(`${what}.dataset_version`, 'must match the observed publication on the same response')
    }
  }
  if (declared !== null && by_status !== null && coverage !== null) {
    let total = 0
    for (const status of OPERATIONS_CHECK_STATUSES) {
      total = safeAdd(total, by_status[status], `${what}.by_status`)
    }
    if (total !== declared) bad(`${what}.by_status`, 'status counts do not sum to declared')
    if (coverage.declared !== declared) bad(`${what}.coverage.declared`, 'must equal declared')
    let executed = 0
    for (const status of OPERATIONS_EXECUTED_CHECK_STATUSES) {
      executed = safeAdd(executed, by_status[status], `${what}.coverage.executed`)
    }
    if (coverage.executed !== executed) {
      bad(`${what}.coverage.executed`, 'must equal passed + failed + errored')
    }
  }

  return { evidence, observed_at, availability, dataset_version, declared, by_status, coverage, note }
}

function parseDbtModelCounts(v: unknown, what: string): OperationsDbtModelCounts {
  const o = obj(v, what)
  exact(o, OPERATIONS_DBT_MODEL_STATUSES, what)
  return {
    success: int(o.success, `${what}.success`),
    error: int(o.error, `${what}.error`),
    skipped: int(o.skipped, `${what}.skipped`),
    not_executed: int(o.not_executed, `${what}.not_executed`),
  }
}

function parseDbtLastRun(v: unknown, what: string): OperationsDbtLastRun {
  const o = obj(v, what)
  exact(o, ['started_at', 'recorded_at', 'duration_seconds', 'models', 'completeness'], what)
  const started_at = isoDateTime(o.started_at, `${what}.started_at`)
  const recorded_at = isoDateTime(o.recorded_at, `${what}.recorded_at`)
  const startMicros = instantMicros(started_at)!
  const recordedMicros = instantMicros(recorded_at)!
  if (recordedMicros < startMicros) {
    bad(what, 'recorded_at cannot precede started_at')
  }
  const duration_seconds = nonNegNum(o.duration_seconds, `${what}.duration_seconds`)
  const models = parseDbtModelCounts(o.models, `${what}.models`)
  const completeness = oneOf(OPERATIONS_COMPLETENESS, o.completeness, `${what}.completeness`)
  return { started_at, recorded_at, duration_seconds, models, completeness }
}

function parseDbtEvidence(v: unknown, what: string, publication: OperationsPublication): OperationsDbtEvidence {
  const o = obj(v, what)
  exact(o, ['evidence', 'observed_at', 'availability', 'dataset_version', 'last_run', 'reason', 'history'], what)
  const evidence = oneOf(['historical', 'unavailable'] as const, o.evidence, `${what}.evidence`)
  const observed_at = isoDateTime(o.observed_at, `${what}.observed_at`)
  const availability = oneOf(OPERATIONS_EVIDENCE_AVAILABILITIES, o.availability, `${what}.availability`)
  const dataset_version = nstr(o.dataset_version, `${what}.dataset_version`)
  const last_run = o.last_run === null ? null : parseDbtLastRun(o.last_run, `${what}.last_run`)
  const reason = nOneOf(OPERATIONS_EVIDENCE_AVAILABILITIES, o.reason, `${what}.reason`)
  const history = str(o.history, `${what}.history`)

  if ((evidence === 'historical') !== (last_run !== null)) {
    bad(what, 'evidence must be historical if and only if last_run is present')
  }
  if (last_run !== null) {
    if (reason !== null) bad(`${what}.reason`, 'reason must be null when last_run is present')
    if (availability !== 'retained') bad(`${what}.availability`, 'last_run requires retained availability')
    if (dataset_version === null) bad(`${what}.dataset_version`, 'last_run requires a matched dataset_version')
  } else if (reason !== availability) {
    bad(`${what}.reason`, 'reason must equal availability when last_run is null')
  }
  if (WITHHELD_EVIDENCE_AVAILABILITIES.has(availability) && (dataset_version !== null || last_run !== null)) {
    bad(what, `${availability} dbt_evidence must withhold dataset_version and last_run`)
  }
  if (dataset_version !== null) {
    if (publication.evidence !== 'observed' || dataset_version !== publication.dataset_version) {
      bad(`${what}.dataset_version`, 'must match the observed publication on the same response')
    }
  }

  return { evidence, observed_at, availability, dataset_version, last_run, reason, history }
}

function parseWindow(v: unknown, what: string): OperationsWindow {
  const o = obj(v, what)
  exact(o, ['max_runs', 'runs', 'truncated'], what)
  const max_runs = int(o.max_runs, `${what}.max_runs`, OPERATIONS_WINDOW_MAX_RUNS, OPERATIONS_WINDOW_MAX_RUNS)
  const runs = int(o.runs, `${what}.runs`, 0, max_runs)
  const truncated = bool(o.truncated, `${what}.truncated`)
  if (truncated && runs !== max_runs) {
    bad(what, `truncated window must report ${max_runs} runs`)
  }
  return { max_runs, runs, truncated }
}

function parseTotals(v: unknown, what: string, window: OperationsWindow): OperationsTotals {
  const o = obj(v, what)
  exact(o, ['scope', 'running', 'succeeded', 'failed', 'cancelled', 'interrupted', 'recovered'], what)
  const scope = oneOf(['recent_window'] as const, o.scope, `${what}.scope`)
  const running = int(o.running, `${what}.running`, 0, window.max_runs)
  const succeeded = int(o.succeeded, `${what}.succeeded`, 0, window.max_runs)
  const failed = int(o.failed, `${what}.failed`, 0, window.max_runs)
  const cancelled = int(o.cancelled, `${what}.cancelled`, 0, window.max_runs)
  const interrupted = int(o.interrupted, `${what}.interrupted`, 0, window.max_runs)
  const recovered = int(o.recovered, `${what}.recovered`, 0, window.runs)

  if (running + succeeded + failed + cancelled + interrupted !== window.runs) {
    bad(what, 'state totals must sum to window.runs')
  }

  return { scope, running, succeeded, failed, cancelled, interrupted, recovered }
}

function parseCurrentPublication(v: unknown, what: string): OperationsCurrentPublication {
  const o = obj(v, what)
  exact(o, ['attribution', 'run_id', 'dataset_version', 'published_at'], what)
  const attribution = oneOf(OPERATIONS_ATTRIBUTIONS, o.attribution, `${what}.attribution`)
  const run_id = nint(o.run_id, `${what}.run_id`, 1, OPERATIONS_MAX_RUN_ID)
  const dataset_version = nstr(o.dataset_version, `${what}.dataset_version`)
  const published_at = nIsoDateTime(o.published_at, `${what}.published_at`)

  if ((attribution === 'attributed') !== (run_id !== null)) {
    bad(`${what}.run_id`, 'run_id must be present if and only if attribution is attributed')
  }
  const tied = TIED_ATTRIBUTIONS.has(attribution)
  if ((dataset_version !== null) !== tied || (published_at !== null) !== tied) {
    bad(what, 'dataset_version and published_at must be present if and only if attribution is tied to the observed publication')
  }

  return { attribution, run_id, dataset_version, published_at }
}

function parseActiveRun(v: unknown, what: string): OperationsActiveRun {
  const o = obj(v, what)
  exact(
    o,
    ['run_id', 'source', 'state', 'started_at', 'elapsed_seconds', 'cancel_requested_at', 'supervision', 'awaiting_recovery'],
    what,
  )
  const run_id = int(o.run_id, `${what}.run_id`, 1, OPERATIONS_MAX_RUN_ID)
  const source = oneOf(OPERATIONS_SOURCES, o.source, `${what}.source`)
  const state = oneOf(['running'] as const, o.state, `${what}.state`)
  const started_at = isoDateTime(o.started_at, `${what}.started_at`)
  const elapsed_seconds = nNonNegNum(o.elapsed_seconds, `${what}.elapsed_seconds`)
  const cancel_requested_at = nIsoDateTime(o.cancel_requested_at, `${what}.cancel_requested_at`)
  const supervision = oneOf(OPERATIONS_ACTIVE_SUPERVISION_STATES, o.supervision, `${what}.supervision`)
  const awaiting_recovery = nbool(o.awaiting_recovery, `${what}.awaiting_recovery`)

  const expected = expectedAwaitingRecovery(state, supervision, elapsed_seconds)
  if (awaiting_recovery !== expected) {
    bad(`${what}.awaiting_recovery`, 'disagrees with supervision and elapsed_seconds')
  }

  return { run_id, source, state, started_at, elapsed_seconds, cancel_requested_at, supervision, awaiting_recovery }
}

function parseRunPublication(v: unknown, what: string): OperationsRunPublication {
  const o = obj(v, what)
  exact(o, ['dataset_version', 'published_at', 'publish_attempt', 'is_current'], what)
  const dataset_version = str(o.dataset_version, `${what}.dataset_version`)
  const published_at = isoDateTime(o.published_at, `${what}.published_at`)
  const rawAttempt = int(o.publish_attempt, `${what}.publish_attempt`, 1, OPERATIONS_PUBLISH_MAX_ATTEMPTS)
  if (!OPERATIONS_PUBLISH_ATTEMPTS.includes(rawAttempt as 1 | 2)) {
    bad(`${what}.publish_attempt`, 'expected 1 or 2')
  }
  const publish_attempt = rawAttempt as 1 | 2
  const is_current = nbool(o.is_current, `${what}.is_current`)
  return { dataset_version, published_at, publish_attempt, is_current }
}

function parseAttempt(v: unknown, what: string): OperationsAttempt {
  const o = obj(v, what)
  exact(o, ['stage', 'attempt', 'state', 'result', 'error_class', 'started_at', 'finished_at', 'duration_seconds'], what)
  const stage = oneOf(OPERATIONS_STAGES, o.stage, `${what}.stage`)
  const maxAttempt = stage === 'ingest' ? OPERATIONS_INGEST_MAX_ATTEMPTS : OPERATIONS_PUBLISH_MAX_ATTEMPTS
  const attempt = int(o.attempt, `${what}.attempt`, 1, maxAttempt)
  const state = oneOf(OPERATIONS_ATTEMPT_STATES, o.state, `${what}.state`)
  const result = nOneOf(OPERATIONS_ATTEMPT_RESULTS, o.result, `${what}.result`)
  const error_class = nOneOf(OPERATIONS_ERROR_CLASSES, o.error_class, `${what}.error_class`)
  const started_at = isoDateTime(o.started_at, `${what}.started_at`)
  const finished_at = nIsoDateTime(o.finished_at, `${what}.finished_at`)
  const duration_seconds = nNonNegNum(o.duration_seconds, `${what}.duration_seconds`)

  if ((state === 'running') !== (finished_at === null)) {
    bad(what, 'finished_at must be null if and only if attempt state is running')
  }
  if (finished_at === null) {
    if (duration_seconds !== null) bad(`${what}.duration_seconds`, 'running attempt cannot carry duration_seconds')
  } else {
    const startMicros = instantMicros(started_at)!
    const finishMicros = instantMicros(finished_at)!
    if (finishMicros < startMicros) {
      if (duration_seconds !== null) bad(`${what}.duration_seconds`, 'clock-stepped attempt must report null duration_seconds')
    } else if (duration_seconds === null) {
      bad(`${what}.duration_seconds`, 'finished attempt with non-negative elapsed time requires duration_seconds')
    }
  }

  return { stage, attempt, state, result, error_class, started_at, finished_at, duration_seconds }
}

function parseRun(v: unknown, what: string): OperationsRun {
  const o = obj(v, what)
  exact(
    o,
    [
      'run_id',
      'source',
      'state',
      'outcome',
      'error_class',
      'recovered',
      'cancel_requested_at',
      'started_at',
      'finished_at',
      'duration_seconds',
      'elapsed_seconds',
      'supervision',
      'awaiting_recovery',
      'publication',
      'attempts',
    ],
    what,
  )
  const run_id = int(o.run_id, `${what}.run_id`, 1, OPERATIONS_MAX_RUN_ID)
  const source = oneOf(OPERATIONS_SOURCES, o.source, `${what}.source`)
  const state = oneOf(OPERATIONS_RUN_STATES, o.state, `${what}.state`)
  const outcome = nOneOf(OPERATIONS_OUTCOMES, o.outcome, `${what}.outcome`)
  const error_class = nOneOf(OPERATIONS_ERROR_CLASSES, o.error_class, `${what}.error_class`)
  const recovered = bool(o.recovered, `${what}.recovered`)
  const cancel_requested_at = nIsoDateTime(o.cancel_requested_at, `${what}.cancel_requested_at`)
  const started_at = isoDateTime(o.started_at, `${what}.started_at`)
  const finished_at = nIsoDateTime(o.finished_at, `${what}.finished_at`)
  const duration_seconds = nNonNegNum(o.duration_seconds, `${what}.duration_seconds`)
  const elapsed_seconds = nNonNegNum(o.elapsed_seconds, `${what}.elapsed_seconds`)
  const supervision = oneOf(OPERATIONS_SUPERVISION_STATES, o.supervision, `${what}.supervision`)
  const awaiting_recovery = nbool(o.awaiting_recovery, `${what}.awaiting_recovery`)
  const publication = o.publication === null ? null : parseRunPublication(o.publication, `${what}.publication`)

  if ((state === 'running') !== (finished_at === null)) {
    bad(what, 'finished_at must be null if and only if run state is running')
  }
  if ((supervision === 'not_applicable') !== (state !== 'running')) {
    bad(`${what}.supervision`, 'supervision is not_applicable if and only if run is not running')
  }
  if (state === 'running') {
    if (duration_seconds !== null) bad(`${what}.duration_seconds`, 'running run cannot carry duration_seconds')
  } else {
    if (elapsed_seconds !== null) bad(`${what}.elapsed_seconds`, 'finished run cannot carry elapsed_seconds')
    const startMicros = instantMicros(started_at)!
    const finishMicros = instantMicros(finished_at!)!
    if (finishMicros < startMicros) {
      if (duration_seconds !== null) bad(`${what}.duration_seconds`, 'clock-stepped run must report null duration_seconds')
    } else if (duration_seconds === null) {
      bad(`${what}.duration_seconds`, 'finished run with non-negative elapsed time requires duration_seconds')
    }
  }
  const expectedAwaiting = expectedAwaitingRecovery(state, supervision, elapsed_seconds)
  if (awaiting_recovery !== expectedAwaiting) {
    bad(`${what}.awaiting_recovery`, 'disagrees with state, supervision and elapsed_seconds')
  }

  const rawAttempts = arr(o.attempts, `${what}.attempts`, OPERATIONS_MAX_ATTEMPTS_PER_RUN)
  const attempts = rawAttempts.map((a, i) => parseAttempt(a, `${what}.attempts[${i}]`))
  const seenAttempts = new Set<string>()
  let ingestCount = 0
  let publishCount = 0
  for (const a of attempts) {
    const key = `${a.stage}:${a.attempt}`
    if (seenAttempts.has(key)) bad(`${what}.attempts`, `duplicate attempt ${key}`)
    seenAttempts.add(key)
    if (a.stage === 'ingest') ingestCount += 1
    else publishCount += 1
  }
  if (ingestCount > OPERATIONS_INGEST_MAX_ATTEMPTS) {
    bad(`${what}.attempts`, `at most ${OPERATIONS_INGEST_MAX_ATTEMPTS} ingest attempts allowed`)
  }
  if (publishCount > OPERATIONS_PUBLISH_MAX_ATTEMPTS) {
    bad(`${what}.attempts`, `at most ${OPERATIONS_PUBLISH_MAX_ATTEMPTS} publish attempts allowed`)
  }

  return {
    run_id,
    source,
    state,
    outcome,
    error_class,
    recovered,
    cancel_requested_at,
    started_at,
    finished_at,
    duration_seconds,
    elapsed_seconds,
    supervision,
    awaiting_recovery,
    publication,
    attempts,
  }
}

const SUMMARY_ORCHESTRATION_KEYS = [
  'evidence',
  'state',
  'reason',
  'observed_at',
  'window',
  'totals',
  'last_success_in_window_finished_at',
  'current_publication',
  'active_run',
] as const

const DETAIL_ORCHESTRATION_KEYS = [...SUMMARY_ORCHESTRATION_KEYS, 'runs', 'note'] as const

function parseOrchestrationCore(
  o: Obj,
  what: string,
  publication: OperationsPublication,
  readiness?: OperationsReadiness,
): OperationsOrchestrationSummary {
  const evidence = oneOf(['observed', 'unavailable'] as const, o.evidence, `${what}.evidence`)
  const state = oneOf(OPERATIONS_LEDGER_STATES, o.state, `${what}.state`)
  const reason = nOneOf(OPERATIONS_LEDGER_REASONS, o.reason, `${what}.reason`)
  const observed_at = isoDateTime(o.observed_at, `${what}.observed_at`)
  const current_publication = parseCurrentPublication(o.current_publication, `${what}.current_publication`)

  const ledgerReadable = state === 'observed' || state === 'empty'
  if ((evidence === 'observed') !== ledgerReadable) {
    bad(what, 'evidence must be observed if and only if ledger state is observed or empty')
  }
  if (state === 'unavailable') {
    if (reason === null) bad(`${what}.reason`, 'unavailable ledger state requires a reason')
  } else if (reason !== null) {
    bad(`${what}.reason`, `${state} ledger state cannot carry an unavailability reason`)
  }

  if (!ledgerReadable) {
    if (o.window !== null || o.totals !== null || o.last_success_in_window_finished_at !== null || o.active_run !== null) {
      bad(what, `${state} ledger state must report null window, totals, last_success_in_window_finished_at and active_run`)
    }
    if (current_publication.attribution !== 'unobserved') {
      bad(`${what}.current_publication.attribution`, `${state} ledger state must report unobserved attribution`)
    }
    return {
      evidence,
      state,
      reason,
      observed_at,
      window: null,
      totals: null,
      last_success_in_window_finished_at: null,
      current_publication,
      active_run: null,
    }
  }

  if (o.window === null || o.totals === null) {
    bad(what, `${state} ledger state must include window and totals`)
  }
  const window = parseWindow(o.window, `${what}.window`)
  const totals = parseTotals(o.totals, `${what}.totals`, window)
  const last_success_in_window_finished_at = nIsoDateTime(
    o.last_success_in_window_finished_at,
    `${what}.last_success_in_window_finished_at`,
  )
  const active_run = o.active_run === null ? null : parseActiveRun(o.active_run, `${what}.active_run`)

  if ((state === 'empty') !== (window.runs === 0)) {
    bad(what, 'ledger state is empty if and only if window.runs is 0')
  }
  if (totals.succeeded === 0 && last_success_in_window_finished_at !== null) {
    bad(`${what}.last_success_in_window_finished_at`, 'must be null when no succeeded runs exist in window')
  }
  if (totals.succeeded > 0 && last_success_in_window_finished_at === null) {
    bad(`${what}.last_success_in_window_finished_at`, 'must be present when succeeded runs exist in window')
  }
  if (active_run !== null && totals.running === 0) {
    bad(`${what}.active_run`, 'cannot be present when totals.running is 0')
  }

  // Attribution consistency with window truncation and same-response publication identity.
  if (current_publication.attribution === 'outside_window' && !window.truncated) {
    bad(`${what}.current_publication.attribution`, 'outside_window requires a truncated window')
  }
  if (current_publication.attribution === 'unattributed' && window.truncated) {
    bad(`${what}.current_publication.attribution`, 'unattributed requires a non-truncated window')
  }
  if (TIED_ATTRIBUTIONS.has(current_publication.attribution)) {
    if (
      publication.evidence !== 'observed' ||
      current_publication.dataset_version !== publication.dataset_version ||
      !sameInstant(current_publication.published_at, publication.published_at)
    ) {
      bad(`${what}.current_publication`, 'tied attribution must match the observed publication identity at microsecond precision')
    }
  } else if (current_publication.attribution === 'no_publication') {
    if (publication.evidence !== 'unavailable') {
      bad(`${what}.current_publication.attribution`, 'no_publication disagrees with an observed publication')
    }
    if (readiness && (readiness.checks.database !== 'ok' || readiness.checks.publication !== 'missing')) {
      bad(`${what}.current_publication.attribution`, 'no_publication requires database ok and missing publication')
    }
  } else if (current_publication.attribution === 'unobserved') {
    if (publication.evidence !== 'unavailable') {
      bad(`${what}.current_publication.attribution`, 'unobserved attribution disagrees with an observed publication')
    }
    if (readiness && readiness.checks.database !== 'failed') {
      bad(`${what}.current_publication.attribution`, 'unobserved attribution on a readable ledger requires failed database probe')
    }
  }

  return {
    evidence,
    state,
    reason,
    observed_at,
    window,
    totals,
    last_success_in_window_finished_at,
    current_publication,
    active_run,
  }
}

function parseOrchestrationSummary(
  v: unknown,
  what: string,
  publication: OperationsPublication,
  readiness: OperationsReadiness,
): OperationsOrchestrationSummary {
  const o = obj(v, what)
  exact(o, SUMMARY_ORCHESTRATION_KEYS, what)
  return parseOrchestrationCore(o, what, publication, readiness)
}

function sameNullableInstant(a: string | null, b: string | null): boolean {
  if (a === null && b === null) return true
  if (a === null || b === null) return false
  return sameInstant(a, b)
}

function parseOrchestrationDetail(
  v: unknown,
  what: string,
  publication: OperationsPublication,
): OperationsOrchestrationDetail {
  const o = obj(v, what)
  exact(o, DETAIL_ORCHESTRATION_KEYS, what)
  const summary = parseOrchestrationCore(o, what, publication)
  const note = str(o.note, `${what}.note`)
  const rawRuns = arr(o.runs, `${what}.runs`, OPERATIONS_RESPONSE_MAX_RUNS)
  const runs = rawRuns.map((r, i) => parseRun(r, `${what}.runs[${i}]`))

  if (summary.window === null || summary.totals === null) {
    if (runs.length !== 0) bad(`${what}.runs`, `${summary.state} ledger state must return an empty runs list`)
    return { ...summary, runs, note }
  }

  const expectedRuns = Math.min(OPERATIONS_RESPONSE_MAX_RUNS, summary.window.runs)
  if (runs.length !== expectedRuns) {
    bad(`${what}.runs`, `expected ${expectedRuns} runs for a window of ${summary.window.runs} (limit ${OPERATIONS_RESPONSE_MAX_RUNS})`)
  }

  // Strict descending run_id order without duplicates.
  for (let i = 1; i < runs.length; i++) {
    if (runs[i].run_id >= runs[i - 1].run_id) {
      bad(`${what}.runs`, 'runs must be ordered by strictly descending run_id')
    }
  }

  // active_run reflects runs[0] if and only if runs[0].state === 'running'.
  const newest = runs[0]
  if (newest && newest.state === 'running') {
    const active = summary.active_run
    if (
      active === null ||
      active.run_id !== newest.run_id ||
      active.source !== newest.source ||
      !sameInstant(active.started_at, newest.started_at) ||
      active.elapsed_seconds !== newest.elapsed_seconds ||
      !sameNullableInstant(active.cancel_requested_at, newest.cancel_requested_at) ||
      active.supervision !== newest.supervision ||
      active.awaiting_recovery !== newest.awaiting_recovery
    ) {
      bad(`${what}.active_run`, 'must match runs[0] when the newest run is running')
    }
  } else if (summary.active_run !== null) {
    bad(`${what}.active_run`, 'must be null when the newest run is not running')
  }

  // Consistency between returned runs and window totals.
  const counts: Record<OperationsRunState, number> = {
    running: 0,
    succeeded: 0,
    failed: 0,
    cancelled: 0,
    interrupted: 0,
  }
  let recoveredCount = 0
  let maxSucceededMicros: bigint | undefined
  for (const run of runs) {
    counts[run.state] += 1
    if (run.recovered) recoveredCount += 1
    if (run.state === 'succeeded') {
      const m = instantMicros(run.finished_at!)!
      if (maxSucceededMicros === undefined || m > maxSucceededMicros) maxSucceededMicros = m
    }
  }

  const fullWindowReturned = summary.window.runs <= OPERATIONS_RESPONSE_MAX_RUNS
  for (const state of OPERATIONS_RUN_STATES) {
    if (fullWindowReturned ? counts[state] !== summary.totals[state] : counts[state] > summary.totals[state]) {
      bad(`${what}.runs`, `${state} count disagrees with window totals`)
    }
  }
  if (fullWindowReturned ? recoveredCount !== summary.totals.recovered : recoveredCount > summary.totals.recovered) {
    bad(`${what}.runs`, 'recovered count disagrees with window totals')
  }

  if (maxSucceededMicros !== undefined) {
    const lastSuccessMicros = instantMicros(summary.last_success_in_window_finished_at)!
    if (maxSucceededMicros > lastSuccessMicros) {
      bad(`${what}.last_success_in_window_finished_at`, 'precedes a succeeded run in runs[]')
    }
    if (fullWindowReturned && maxSucceededMicros !== lastSuccessMicros) {
      bad(`${what}.last_success_in_window_finished_at`, 'must equal the newest succeeded run finish time when all window runs are returned')
    }
  }

  // Consistency of run.publication.is_current with current_publication.
  const isCurrentWithheld = IS_CURRENT_WITHHELD_ATTRIBUTIONS.has(summary.current_publication.attribution)
  let sawAttributedOwner = false
  for (const run of runs) {
    const isOwner = summary.current_publication.attribution === 'attributed' && run.run_id === summary.current_publication.run_id
    if (isOwner) sawAttributedOwner = true
    if (run.publication === null) {
      if (isOwner) bad(`${what}.runs`, 'attributed current publication run must carry publication details')
      continue
    }
    if (isCurrentWithheld) {
      if (run.publication.is_current !== null) {
        bad(`${what}.runs`, `is_current must be null when attribution is ${summary.current_publication.attribution}`)
      }
    } else {
      if (run.publication.is_current === null) {
        bad(`${what}.runs`, `is_current must be boolean when attribution is ${summary.current_publication.attribution}`)
      }
      if (run.publication.is_current !== isOwner) {
        bad(`${what}.runs`, 'is_current disagrees with current_publication.run_id')
      }
      if (isOwner) {
        if (
          run.publication.dataset_version !== summary.current_publication.dataset_version ||
          !sameInstant(run.publication.published_at, summary.current_publication.published_at)
        ) {
          bad(`${what}.runs`, 'attributed run publication identity disagrees with current_publication')
        }
      }
    }
  }
  if (fullWindowReturned && summary.current_publication.attribution === 'attributed' && !sawAttributedOwner) {
    bad(`${what}.current_publication.run_id`, 'attributed run_id is absent even though all window runs were returned')
  }

  return { ...summary, runs, note }
}

/** Validates a `GET /api/v1/operations/health` response strictly against the DP-06E contract. */
export function parseOperationsHealth(v: unknown): OperationsHealth {
  return withRecordedRequestId(v, parseOperationsHealthBody)
}

function parseOperationsHealthBody(v: unknown): OperationsHealth {
  const o = obj(v, 'operations.health')
  exact(
    o,
    ['generated_at', 'evidence_legend', 'readiness', 'publication', 'components', 'quality', 'orchestration'],
    'operations.health',
  )
  const generated_at = isoDateTime(o.generated_at, 'operations.health.generated_at')
  const evidence_legend = parseEvidenceLegend(o.evidence_legend, 'operations.health.evidence_legend')
  const readiness = parseReadiness(o.readiness, 'operations.health.readiness')
  const publication = parsePublication(o.publication, 'operations.health.publication')
  const components = parseComponents(o.components, 'operations.health.components')
  const quality = parseChecksStatus(o.quality, 'operations.health.quality', publication)
  const orchestration = parseOrchestrationSummary(
    o.orchestration,
    'operations.health.orchestration',
    publication,
    readiness,
  )

  // Single-probe and single-heavy-cache consistency guaranteed by backend/operations_http.py:health_body.
  // Separate caches (light vs heavy vs orchestration) intentionally keep independent observed_at instants.
  if (!sameInstant(readiness.observed_at, publication.observed_at)) {
    bad('operations.health', 'readiness.observed_at and publication.observed_at must share the same light probe instant')
  }
  if (!sameInstant(components.observed_at, quality.observed_at)) {
    bad('operations.health', 'components.observed_at and quality.observed_at must share the same heavy cache instant')
  }
  if (components.catalog !== readiness.optional.catalog || components.quality_inventory !== readiness.optional.quality_inventory) {
    bad('operations.health.components', 'optional component states disagree with readiness.optional')
  }
  if ((readiness.checks.publication === 'observed') !== (publication.evidence === 'observed')) {
    bad('operations.health.publication', 'evidence disagrees with readiness.checks.publication')
  }
  if (readiness.checks.publication === 'missing' && publication.reason !== 'missing') {
    bad('operations.health.publication.reason', 'must be missing when readiness.checks.publication is missing')
  }
  if (
    readiness.checks.publication === 'unknown' &&
    publication.reason !== 'unknown' &&
    publication.reason !== 'unobserved'
  ) {
    bad('operations.health.publication.reason', 'must be unknown or unobserved when readiness.checks.publication is unknown')
  }

  return { generated_at, evidence_legend, readiness, publication, components, quality, orchestration }
}

/** Validates a `GET /api/v1/operations/pipeline` response strictly against the DP-06E contract. */
export function parseOperationsPipeline(v: unknown): OperationsPipeline {
  return withRecordedRequestId(v, parseOperationsPipelineBody)
}

function parseOperationsPipelineBody(v: unknown): OperationsPipeline {
  const o = obj(v, 'operations.pipeline')
  exact(o, ['generated_at', 'evidence_legend', 'publication', 'dbt_evidence', 'orchestration'], 'operations.pipeline')
  const generated_at = isoDateTime(o.generated_at, 'operations.pipeline.generated_at')
  const evidence_legend = parseEvidenceLegend(o.evidence_legend, 'operations.pipeline.evidence_legend')
  const publication = parsePublication(o.publication, 'operations.pipeline.publication')
  const dbt_evidence = parseDbtEvidence(o.dbt_evidence, 'operations.pipeline.dbt_evidence', publication)
  const orchestration = parseOrchestrationDetail(o.orchestration, 'operations.pipeline.orchestration', publication)

  return { generated_at, evidence_legend, publication, dbt_evidence, orchestration }
}

/** Validates the dedicated `OperationsErrorBody` envelope emitted on 404, 405, 422, and 500 responses. */
export function parseOperationsError(v: unknown): OperationsErrorBody {
  const o = obj(v, 'operations.error')
  exact(o, ['error'], 'operations.error')
  const err = obj(o.error, 'operations.error.error')
  exact(err, ['code', 'message', 'request_id'], 'operations.error.error')
  return {
    error: {
      code: oneOf(OPERATIONS_ERROR_CODES, err.code, 'operations.error.error.code'),
      message: str(err.message, 'operations.error.error.message'),
      request_id: str(err.request_id, 'operations.error.error.request_id', 128),
    },
  }
}

/** Extracts the publication identity and its observation instant from one Operations response. */
export function publicationIdentityOf(res: OperationsHealth | OperationsPipeline): OperationsPublicationIdentity {
  return {
    evidence: res.publication.evidence,
    observed_at: res.publication.observed_at,
    dataset_version: res.publication.dataset_version,
    published_at: res.publication.published_at,
    reason: res.publication.reason,
  }
}

/**
 * Compares the observed publication identities of two independently timed Operations responses (for example,
 * `/health` and `/pipeline`) at microsecond precision WITHOUT merging them into a single atomic snapshot.
 *
 * - Both `observed_at` instants are preserved in the result.
 * - Missing or unavailable publications never yield `same_publication` or `different_publication`.
 * - A one-microsecond `published_at` difference is detected as `different_publication`.
 */
export function compareOperationsPublications(
  a: OperationsPublicationIdentity | undefined,
  b: OperationsPublicationIdentity | undefined,
): OperationsPublicationComparison {
  if (!a || !b) {
    return {
      status: 'unknown',
      observed_at: [a?.observed_at ?? null, b?.observed_at ?? null],
      reason: 'Both responses must be observed before their publication identities can be compared.',
    }
  }
  const observed_at: readonly [string, string] = [a.observed_at, b.observed_at]
  if (
    a.evidence !== 'observed' ||
    b.evidence !== 'observed' ||
    !a.dataset_version ||
    !b.dataset_version ||
    !a.published_at ||
    !b.published_at
  ) {
    return {
      status: 'unknown',
      observed_at,
      reason: 'At least one response did not observe a published dataset identity.',
    }
  }

  const ma = instantMicros(a.published_at)
  const mb = instantMicros(b.published_at)
  if (ma === undefined || mb === undefined) {
    return {
      status: 'unknown',
      observed_at,
      reason: 'At least one publication timestamp is not a valid RFC 3339 instant.',
    }
  }

  const diffFields: ('dataset_version' | 'published_at')[] = []
  if (a.dataset_version !== b.dataset_version) diffFields.push('dataset_version')
  if (ma !== mb) diffFields.push('published_at')
  if (diffFields.length > 0) {
    return {
      status: 'different_publication',
      fields: diffFields,
      observed_at,
      reason:
        diffFields.length === 1 && diffFields[0] === 'published_at'
          ? 'The responses share dataset_version but were published at different microsecond instants.'
          : 'The responses observed different published datasets.',
    }
  }

  return {
    status: 'same_publication',
    dataset_version: a.dataset_version,
    published_at: a.published_at,
    observed_at,
    same_observation_instant: sameInstant(a.observed_at, b.observed_at),
  }
}

/** Classifies a publication section into observed, unknown (DB failure/unknown probe), or unavailable. */
export function publicationEpistemicState(pub: OperationsPublication): OperationsEpistemicState {
  if (pub.evidence === 'observed') return 'observed'
  return pub.reason === 'unknown' ? 'unknown' : 'unavailable'
}

/** Classifies a readiness publication check into observed, unknown, or unavailable (missing). */
export function readinessPublicationEpistemicState(
  state: OperationsReadiness['checks']['publication'],
): OperationsEpistemicState {
  if (state === 'observed') return 'observed'
  return state === 'unknown' ? 'unknown' : 'unavailable'
}

/** Classifies whether an active run's supervision/recovery status was established (`observed`) or inconclusive (`unknown`). */
export function activeRunSupervisionEpistemicState(
  run: Pick<OperationsActiveRun, 'supervision' | 'awaiting_recovery'>,
): 'observed' | 'unknown' {
  return run.supervision === 'unknown' || run.awaiting_recovery === null ? 'unknown' : 'observed'
}

/** Classifies quality check status or dbt build evidence into historical vs unavailable. */
export function retainedEvidenceEpistemicState(
  section: Pick<OperationsChecksStatus | OperationsDbtEvidence, 'evidence'>,
): 'historical' | 'unavailable' {
  return section.evidence
}

/** Classifies orchestration ledger evidence into observed vs unavailable. */
export function orchestrationEpistemicState(
  orch: Pick<OperationsOrchestrationSummary, 'evidence'>,
): 'observed' | 'unavailable' {
  return orch.evidence
}

/** Wraps any raw Operations transport so every response is strictly runtime-validated and honours cancellation. */
export function validatedOperations(raw: OperationsTransport): OperationsApi {
  const abortError = () => new DOMException('Aborted', 'AbortError')
  return {
    getHealth: async (signal) => {
      if (signal?.aborted) throw abortError()
      const data = await raw.getHealth(signal)
      if (signal?.aborted) throw abortError()
      return parseOperationsHealth(data)
    },
    getPipeline: async (signal) => {
      if (signal?.aborted) throw abortError()
      const data = await raw.getPipeline(signal)
      if (signal?.aborted) throw abortError()
      return parseOperationsPipeline(data)
    },
  }
}
