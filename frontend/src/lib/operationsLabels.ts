import {
  OPERATIONS_GRACE_SECONDS,
  type OperationsAttempt,
  type OperationsAttemptResult,
  type OperationsAttemptState,
  type OperationsAttribution,
  type OperationsCopilotState,
  type OperationsCurrentPublication,
  type OperationsDatabaseState,
  type OperationsEpistemicState,
  type OperationsErrorClass,
  type OperationsEvidenceAvailability,
  type OperationsLabState,
  type OperationsLedgerReason,
  type OperationsLedgerState,
  type OperationsOptionalComponentState,
  type OperationsOutcome,
  type OperationsPublication,
  type OperationsPublicationCheckState,
  type OperationsPublicationReason,
  type OperationsReadiness,
  type OperationsReadinessStatus,
  type OperationsRunState,
  type OperationsStage,
  type OperationsSupervision,
} from '../api/operations-types'
import { instantMicros } from './dates'
import { formatInt } from './format'
import { AVAILABILITY_LABELS } from './qualityLabels'

export { COMPLETENESS_LABELS, MODEL_STATUS_LABELS, STATUS_LABELS, formatDatasetSource } from './qualityLabels'

export const READINESS_STATUS_LABELS: Record<OperationsReadinessStatus, string> = {
  ready: 'Ready',
  degraded: 'Degraded',
  not_ready: 'Not ready',
}

export const DATABASE_STATE_LABELS: Record<OperationsDatabaseState, string> = {
  ok: 'OK',
  failed: 'Failed',
}

export const PUBLICATION_CHECK_LABELS: Record<OperationsPublicationCheckState, string> = {
  observed: 'Observed',
  missing: 'Missing',
  unknown: 'Unknown',
}

export const OPTIONAL_COMPONENT_LABELS: Record<OperationsOptionalComponentState, string> = {
  loaded: 'Loaded',
  unavailable: 'Unavailable',
}

export const LAB_STATE_LABELS: Record<OperationsLabState, string> = {
  available: 'Available',
  stale: 'Stale',
  missing: 'Missing',
  invalid: 'Invalid',
  unobservable: 'Unobservable',
}

export const COPILOT_STATE_LABELS: Record<OperationsCopilotState, string> = {
  configured: 'Configured',
  not_activated: 'Not activated',
}

export const EPISTEMIC_LABELS: Record<OperationsEpistemicState, string> = {
  observed: 'Observed',
  historical: 'Historical',
  unknown: 'Unknown',
  unavailable: 'Unavailable',
}

export const RUN_STATE_LABELS: Record<OperationsRunState, string> = {
  running: 'Running',
  succeeded: 'Succeeded',
  failed: 'Failed',
  cancelled: 'Cancelled',
  interrupted: 'Interrupted',
}

export const ATTEMPT_STATE_LABELS: Record<OperationsAttemptState, string> = {
  running: 'Running',
  succeeded: 'Succeeded',
  failed: 'Failed',
  timed_out: 'Timed out',
  cancelled: 'Cancelled',
  interrupted: 'Interrupted',
}

export const STAGE_LABELS: Record<OperationsStage, string> = {
  ingest: 'Ingest',
  publish: 'Publish',
}

export const OUTCOME_LABELS: Record<OperationsOutcome, string> = {
  published: 'Published',
  already_current: 'Already current',
}

export const ATTEMPT_RESULT_LABELS: Record<OperationsAttemptResult, string> = {
  loaded: 'Loaded',
  already_loaded: 'Already loaded',
  published: 'Published',
  already_current: 'Already current',
}

export const SUPERVISION_LABELS: Record<OperationsSupervision, string> = {
  held: 'Held',
  not_held: 'Not held',
  unknown: 'Unknown',
  not_applicable: 'Not applicable',
}

export const LEDGER_STATE_LABELS: Record<OperationsLedgerState, string> = {
  observed: 'Observed',
  empty: 'Empty ledger',
  not_installed: 'Not installed',
  incompatible: 'Incompatible schema',
  unavailable: 'Unavailable',
}

export const LEDGER_REASON_LABELS: Record<OperationsLedgerReason, string> = {
  unreachable: 'Database unreachable',
  timeout: 'Ledger query timed out',
  denied: 'Ledger access denied',
  read_failed: 'Ledger read failed',
}

export const ATTRIBUTION_LABELS: Record<OperationsAttribution, string> = {
  attributed: 'Attributed to run',
  unattributed: 'Unattributed in window',
  outside_window: 'Outside recent window',
  no_publication: 'No published dataset',
  publication_changed: 'Publication changed during read',
  unobserved: 'Unobserved',
}

export const PUBLICATION_REASON_LABELS: Record<OperationsPublicationReason, string> = {
  missing: 'No published dataset',
  unknown: 'Unknown (database probe failed)',
  unobserved: 'Unobserved',
}

export const OPERATIONS_AVAILABILITY_LABELS: Record<OperationsEvidenceAvailability, string> = {
  ...AVAILABILITY_LABELS,
  inventory_unavailable: 'Quality inventory unavailable',
  publication_unobserved: 'Publication unobserved',
  publication_changed: 'Publication changed during read',
}

export const ERROR_CLASS_LABELS: Record<OperationsErrorClass, string> = {
  lock_busy: 'Orchestration lock busy',
  db_unavailable: 'Database unavailable',
  db_auth: 'Database authentication failed',
  db_error: 'Database error',
  fenced: 'Fenced by newer supervisor',
  ingest_rejected: 'Ingest rejected',
  publish_rejected: 'Publish rejected',
  dbt_exit_1: 'dbt exited with status 1',
  dbt_exit_2: 'dbt exited with status 2',
  dbt_exit_other: 'dbt exited with unexpected status',
  retention_missing: 'Retained quality evidence missing',
  input_error: 'Input error',
  input_changed: 'Input changed during run',
  identity_mismatch: 'Publication identity mismatch',
  evidence_missing: 'Required evidence missing',
  timeout: 'Stage timed out',
  killed: 'Process terminated',
  containment_unconfirmed: 'Subprocess containment unconfirmed',
  supervision_lost: 'Supervision lost',
  orchestrator_lost: 'Orchestrator lost',
  internal: 'Internal orchestrator error',
}

function formatSecValue(v: number): string {
  if (Number.isInteger(v)) return formatInt(v)
  const rounded = Math.round(v * 10) / 10
  return Number.isInteger(rounded) ? formatInt(rounded) : rounded.toFixed(1)
}

/**
 * Formats a non-negative duration in seconds into readable units without turning `null` into zero.
 * Preserves exact integer seconds and one decimal place for sub-minute fractional readings.
 */
export function formatSecondsDuration(seconds: number | null, fallback = 'Unavailable'): string {
  if (seconds === null) return fallback
  if (!Number.isFinite(seconds) || seconds < 0) return fallback
  if (seconds < 60) return `${formatSecValue(seconds)} s`
  const whole = Math.floor(seconds)
  const frac = seconds - whole
  const hours = Math.floor(whole / 3600)
  const minutes = Math.floor((whole % 3600) / 60)
  const remSec = (whole % 60) + frac
  const secText = remSec > 0 ? `${formatSecValue(remSec)} s` : ''
  if (hours > 0) {
    const parts = [`${formatInt(hours)} h`, `${formatInt(minutes)} m`]
    if (secText) parts.push(secText)
    return parts.join(' ')
  }
  return secText ? `${formatInt(minutes)} m ${secText}` : `${formatInt(minutes)} m`
}

/** Formats duration with exact seconds for inspection contexts where raw precision matters. */
export function formatDurationWithExact(seconds: number | null, fallback = 'Unavailable'): string {
  if (seconds === null) return fallback
  const readable = formatSecondsDuration(seconds, fallback)
  if (seconds < 60) return readable
  return `${readable} (${formatSecValue(seconds)} s)`
}

/** Informational publication age label; never implies staleness. */
export function formatPublishedAge(seconds: number | null): string {
  if (seconds === null) return 'Unavailable'
  return `${formatDurationWithExact(seconds)} · informational`
}

export function formatAwaitingRecovery(
  state: OperationsRunState,
  supervision: OperationsSupervision,
  awaiting: boolean | null,
): string {
  if (state !== 'running') return 'Not applicable'
  if (awaiting === true) return `Awaiting recovery (lock not held past ${OPERATIONS_GRACE_SECONDS} s grace)`
  if (awaiting === false) return 'No (supervision lock held)'
  if (supervision === 'unknown') return 'Unknown (supervision could not be established)'
  return `Unknown (within ${OPERATIONS_GRACE_SECONDS} s startup grace or elapsed time unavailable)`
}

export function formatErrorClass(errorClass: OperationsErrorClass | null): string {
  if (errorClass === null) return 'None'
  return `${ERROR_CLASS_LABELS[errorClass]} (${errorClass})`
}

export function formatIsCurrent(
  isCurrent: boolean | null,
  attribution: OperationsAttribution,
): string {
  if (isCurrent === true) return 'Current observed publication'
  if (isCurrent === false) return 'Not current'
  if (attribution === 'publication_changed') return 'Withheld (publication changed during read)'
  return 'Unknown (current publication unobserved)'
}

export interface AttemptSummary {
  total: number
  ingestCount: number
  publishCount: number
  retries: number
  hasRetries: boolean
}

/** Sorts stage attempts chronologically without mutating the source array. */
export function sortAttemptsChronologically(attempts: readonly OperationsAttempt[]): OperationsAttempt[] {
  const stageRank = (stage: OperationsStage) => (stage === 'ingest' ? 0 : 1)
  return [...attempts].sort((a, b) => {
    const ma = instantMicros(a.started_at)
    const mb = instantMicros(b.started_at)
    if (ma !== undefined && mb !== undefined && ma !== mb) return ma < mb ? -1 : 1
    const sr = stageRank(a.stage) - stageRank(b.stage)
    if (sr !== 0) return sr
    return a.attempt - b.attempt
  })
}

export function summarizeRunAttempts(attempts: readonly OperationsAttempt[]): AttemptSummary {
  let ingestCount = 0
  let publishCount = 0
  for (const a of attempts) {
    if (a.stage === 'ingest') ingestCount += 1
    else publishCount += 1
  }
  const retries = Math.max(0, ingestCount - 1) + Math.max(0, publishCount - 1)
  return {
    total: attempts.length,
    ingestCount,
    publishCount,
    retries,
    hasRetries: retries > 0,
  }
}

export function describeAttribution(
  cp: OperationsCurrentPublication,
  publication: OperationsPublication,
): string {
  switch (cp.attribution) {
    case 'attributed':
      return `Matched to Run #${formatInt(cp.run_id!)} using exact dataset_version and microsecond published_at.`
    case 'unattributed':
      return 'No run in the non-truncated recent window matched the observed dataset_version and published_at.'
    case 'outside_window':
      return 'The recent window is truncated at 50 runs, and no run in those 50 runs matched the observed dataset_version and published_at.'
    case 'no_publication':
      return 'No published dataset exists to attribute to a pipeline run.'
    case 'publication_changed':
      return 'The observed publication changed while reading orchestration history; attribution and is_current flags are withheld.'
    case 'unobserved':
      return publication.evidence === 'unavailable'
        ? 'Publication identity was not observed, so run attribution is withheld.'
        : 'Orchestration ledger was not observed, so run attribution is withheld.'
  }
}

export function describeLedgerUnavailability(
  state: OperationsLedgerState,
  reason: OperationsLedgerReason | null,
): string {
  switch (state) {
    case 'not_installed':
      return 'The pipeline orchestration ledger views are not installed in this warehouse. Never read this as healthy or as failed.'
    case 'incompatible':
      return 'The pipeline orchestration ledger schema does not match the version expected by the API. Never read this as healthy or as failed.'
    case 'unavailable':
      return reason
        ? `The pipeline orchestration ledger could not be read (${LEDGER_REASON_LABELS[reason]}: ${reason}). Never read this as healthy or as failed.`
        : 'The pipeline orchestration ledger could not be read. Never read this as healthy or as failed.'
    case 'empty':
      return 'The pipeline orchestration ledger is installed and readable, with 0 runs recorded.'
    case 'observed':
      return 'The pipeline orchestration ledger is observed.'
  }
}

export function describeDbtUnavailability(reason: OperationsEvidenceAvailability | null): string {
  switch (reason) {
    case 'retained':
      return 'Retained dbt evidence exists for this publication, but valid build timing was unavailable (invocation_started_at was missing or followed generated_at).'
    case 'not_retained':
      return 'No dbt execution record was retained for this publication.'
    case 'not_installed':
      return 'Quality evidence retention is not installed in this warehouse.'
    case 'unobserved':
      return 'Publication was not observed, so retained dbt evidence could not be resolved.'
    case 'unavailable':
      return 'Retained dbt evidence could not be read from storage.'
    case 'invalid':
      return 'Retained dbt evidence failed validation for the observed publication.'
    case 'incompatible':
      return 'Retained dbt evidence uses an incompatible schema version.'
    case 'inventory_unavailable':
      return 'The quality inventory is unavailable, so dbt evidence could not be evaluated.'
    case 'publication_unobserved':
      return 'Publication identity could not be established during the heavy cache read, so dbt evidence is withheld.'
    case 'publication_changed':
      return 'The observed publication changed during the read, so dbt evidence is withheld.'
    case null:
      return 'Historical dbt evidence is unavailable.'
  }
}

export function describeReadiness(readiness: OperationsReadiness): string {
  if (readiness.status === 'ready') {
    return 'Database probe succeeded, a published dataset identity was observed, and optional catalog and quality inventory components are loaded.'
  }
  if (readiness.status === 'degraded') {
    const missing: string[] = []
    if (readiness.optional.catalog === 'unavailable') missing.push('Data Catalog')
    if (readiness.optional.quality_inventory === 'unavailable') missing.push('Quality inventory')
    return `Core database and publication checks succeeded, but optional readiness components are unavailable (${missing.join(', ')}).`
  }
  if (readiness.checks.database === 'failed') {
    return 'Database readiness probe failed; publication identity could not be established (unknown).'
  }
  if (readiness.checks.publication === 'missing') {
    return 'Database probe succeeded, but no published dataset was observed.'
  }
  return 'Core readiness checks did not establish an observed publication.'
}

export function describeLabState(state: OperationsLabState): string {
  switch (state) {
    case 'available':
      return 'Forecasting Lab validation artifacts are present and aligned with the observed publication.'
    case 'stale':
      return 'Forecasting Lab artifacts are valid on disk but do not match the observed publication snapshot (version, source, or coverage mismatch).'
    case 'missing':
      return 'No Forecasting Lab validation artifacts were found for this environment.'
    case 'invalid':
      return 'Forecasting Lab artifacts failed validation checks.'
    case 'unobservable':
      return 'Forecasting Lab alignment could not be established (either the heavy evidence probe failed or no published dataset was observed).'
  }
}

export function describeCopilotState(state: OperationsCopilotState): string {
  return state === 'configured'
    ? 'Backend Copilot executor is configured on the API process; this is not proof of working health and does not connect a live frontend Copilot.'
    : 'Backend Copilot executor is not activated on this API service (neither healthy nor failed).'
}

export function describeQualityAvailability(availability: OperationsEvidenceAvailability): string {
  switch (availability) {
    case 'retained':
      return 'Retained build-time check results are attached to the observed publication and merged with current structural observations.'
    case 'not_retained':
      return 'Build-time quality execution results were not retained for this publication; only current structural observations can execute.'
    case 'not_installed':
      return 'Quality evidence retention tables are not installed; build-time check results are unavailable.'
    case 'unobserved':
      return 'No published dataset was observed, so quality check counts are withheld.'
    case 'unavailable':
      return 'Retained quality evidence could not be read from storage.'
    case 'invalid':
      return 'Retained quality evidence failed integrity or identity validation for the observed publication.'
    case 'incompatible':
      return 'Retained quality evidence uses an incompatible schema version.'
    case 'inventory_unavailable':
      return 'The quality check inventory is unavailable, so declared checks and counts are withheld.'
    case 'publication_unobserved':
      return 'Publication identity was not observed during the heavy cache read, so quality counts are withheld.'
    case 'publication_changed':
      return 'The observed publication changed during the read, so quality counts are withheld.'
  }
}
