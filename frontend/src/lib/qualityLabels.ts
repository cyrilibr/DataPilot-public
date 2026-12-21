import type {
  QualityAvailability,
  QualityCompleteness,
  QualityDimension,
  QualityFailureRows,
  QualityInventoryOrigin,
  QualityKind,
  QualityModelStatus,
  QualityPublicationState,
  QualitySeverity,
  QualitySource,
  QualityStatus,
  QualitySummary,
} from '../api/quality-types'
import { allDeclaredChecksPassed } from '../api/quality-validate'
import { formatInt } from './format'

export const DIMENSION_LABELS: Record<QualityDimension, string> = {
  completeness: 'Completeness',
  uniqueness: 'Uniqueness',
  referential_integrity: 'Referential integrity',
  validity: 'Validity',
  consistency: 'Consistency',
  source_reconciliation: 'Source reconciliation',
  aggregation_reconciliation: 'Aggregation reconciliation',
  schema_conformity: 'Schema conformity',
  temporal_coverage: 'Temporal coverage',
}

export const STATUS_LABELS: Record<QualityStatus, string> = {
  passed: 'Passed',
  failed: 'Failed',
  errored: 'Errored',
  skipped: 'Skipped',
  not_executed: 'Not executed',
  unavailable: 'Unavailable',
}

export const KIND_LABELS: Record<QualityKind, string> = {
  dbt_generic: 'dbt generic test',
  dbt_singular: 'dbt singular test',
  publisher_gate: 'Publisher gate',
  runtime_observation: 'Runtime observation',
}

export const SOURCE_LABELS: Record<QualitySource, string> = {
  dbt_run_results: 'dbt run results',
  publisher_transaction: 'Publisher transaction',
  runtime_observation: 'Runtime observation',
}

export const SEVERITY_LABELS: Record<QualitySeverity, string> = {
  error: 'Error',
  warn: 'Warning',
}

export const AVAILABILITY_LABELS: Record<QualityAvailability, string> = {
  retained: 'Retained evidence',
  not_retained: 'Not retained',
  not_installed: 'Retention not installed',
  unobserved: 'Unobserved publication',
  unavailable: 'Evidence unavailable',
  invalid: 'Invalid evidence',
  incompatible: 'Incompatible schema',
}

export const MODEL_STATUS_LABELS: Record<QualityModelStatus, string> = {
  success: 'Succeeded',
  error: 'Errored',
  skipped: 'Skipped',
  not_executed: 'Not executed',
}

export const INVENTORY_ORIGIN_LABELS: Record<QualityInventoryOrigin, string> = {
  publication: 'Publication snapshot',
  current_build: 'Current build inventory',
}

export const COMPLETENESS_LABELS: Record<QualityCompleteness, string> = {
  complete: 'Complete',
  partial: 'Partial',
}

export const PUBLICATION_STATE_LABELS: Record<QualityPublicationState, string> = {
  observed: 'Observed',
  not_observed: 'Not observed',
}

export const shortDigest = (digest: string): string =>
  digest.length > 16 ? `${digest.slice(0, 8)}…${digest.slice(-6)}` : digest

/** Honest label for `dataset.source`; preserves unrecognized values from degraded `invalid` responses. */
export function formatDatasetSource(source: string): string {
  if (source === 'olist') return 'Olist public dataset'
  if (source === 'synthetic') return 'Synthetic fixture'
  return `Unrecognized source (${source})`
}

/**
 * Formats a check's `failure_rows` while distinguishing explicit zero (`0`), positive counts,
 * `Unavailable`, `Not executed`, `Skipped`, and `Not reported` (when `failure_rows` is `null`).
 */
export function formatFailureRows(rows: number | null, status: QualityStatus): string {
  if (rows !== null) {
    return `${formatInt(rows)} failing ${rows === 1 ? 'row' : 'rows'}`
  }
  switch (status) {
    case 'unavailable':
      return 'Unavailable'
    case 'not_executed':
      return 'Not executed'
    case 'skipped':
      return 'Skipped'
    case 'errored':
      return 'Not reported (errored)'
    case 'passed':
    case 'failed':
      return 'Not reported'
  }
}

/** Formats `summary.failure_rows` without implying row counts exist when `reported_for_checks === 0`. */
export function formatFailureRowsSummary(fr: QualityFailureRows): string {
  if (fr.reported_for_checks === 0) {
    return 'Not reported (0 checks reported a row count)'
  }
  return `${formatInt(fr.sum_of_reported_rows)} across ${formatInt(fr.reported_for_checks)} reporting ${fr.reported_for_checks === 1 ? 'check' : 'checks'}`
}

/** Formats a check's `completed_at` without conflating missing timestamps with unavailable evidence. */
export function formatCompletedAt(completedAt: string | null, status: QualityStatus): string {
  if (completedAt !== null) return completedAt
  switch (status) {
    case 'unavailable':
      return 'Unavailable'
    case 'not_executed':
      return 'Not executed'
    case 'skipped':
      return 'Skipped'
    case 'passed':
    case 'failed':
    case 'errored':
      return 'Not recorded'
  }
}

/** Formats optional text while distinguishing `Unknown`, `Unavailable`, and `Not reported`. */
export function formatNullableText(
  value: string | null,
  fallback: 'Unknown' | 'Unavailable' | 'Not reported' = 'Not reported',
): string {
  return value ?? fallback
}

export interface QualityPosture {
  label: string
  detail: string
  allPassed: boolean
  retained: boolean
}

/**
 * Summarizes the headline quality posture without conflating retained evidence, completeness, and
 * all-checks-passing execution. Never treats `unavailable` or `not_executed` checks as passing.
 */
export function describeQualityPosture(summary: QualitySummary): QualityPosture {
  const { availability, completeness } = summary.publication.evidence
  const { by_status, coverage } = summary
  const allPassed = allDeclaredChecksPassed(summary)

  if (availability !== 'retained') {
    const label = AVAILABILITY_LABELS[availability]
    const executedPart =
      coverage.executed > 0
        ? `Only ${formatInt(coverage.executed)} of ${formatInt(coverage.declared)} declared checks were observed at request time; ${formatInt(by_status.unavailable)} remain unavailable.`
        : `All ${formatInt(coverage.declared)} declared checks are unavailable.`
    return { label, detail: executedPart, allPassed: false, retained: false }
  }

  if (allPassed) {
    return {
      label:
        completeness === 'complete'
          ? 'Retained evidence · all declared checks passed'
          : 'Retained partial evidence · all declared checks passed',
      detail: `${formatInt(by_status.passed)} of ${formatInt(summary.declared)} declared checks passed (${COMPLETENESS_LABELS[completeness ?? 'complete'].toLowerCase()} retained evidence).`,
      allPassed: true,
      retained: true,
    }
  }

  const problems: string[] = []
  if (by_status.failed > 0) problems.push(`${formatInt(by_status.failed)} failed`)
  if (by_status.errored > 0) problems.push(`${formatInt(by_status.errored)} errored`)
  if (by_status.skipped > 0) problems.push(`${formatInt(by_status.skipped)} skipped`)
  if (by_status.not_executed > 0) problems.push(`${formatInt(by_status.not_executed)} not executed`)
  if (by_status.unavailable > 0) problems.push(`${formatInt(by_status.unavailable)} unavailable`)

  const hasFailures = by_status.failed > 0 || by_status.errored > 0
  return {
    label: hasFailures ? 'Retained evidence · check attention required' : 'Retained evidence · partial check coverage',
    detail: `Retained evidence is present (${formatInt(by_status.passed)} of ${formatInt(summary.declared)} passed), but not all declared checks passed: ${problems.join(', ')}.`,
    allPassed: false,
    retained: true,
  }
}
