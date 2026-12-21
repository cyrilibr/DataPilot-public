import type { ApiError } from '../api/errors'
import type {
  QualityCheckDetail,
  QualityCheckItem,
  QualityCheckList,
  QualityChecksFilter,
  QualityDimension,
  QualityEvidence,
  QualitySummary,
} from '../api/quality-types'
import { isPublicationEligibleEvidence } from '../api/quality-validate'
import { QUALITY_FIXTURE } from '../mock/quality'
import type { EvidenceItem, EvidenceSource, Provenance } from '../state/evidence'
import {
  qualityChecksPath,
  type QualityScope,
  type QualitySnapshotState,
} from '../state/useQuality'
import { formatInt } from './format'
import {
  AVAILABILITY_LABELS,
  COMPLETENESS_LABELS,
  DIMENSION_LABELS,
  INVENTORY_ORIGIN_LABELS,
  KIND_LABELS,
  MODEL_STATUS_LABELS,
  PUBLICATION_STATE_LABELS,
  SEVERITY_LABELS,
  SOURCE_LABELS,
  STATUS_LABELS,
  describeQualityPosture,
  formatCompletedAt,
  formatDatasetSource,
  formatFailureRows,
  formatFailureRowsSummary,
  formatNullableText,
  shortDigest,
} from './qualityLabels'

export interface QualityEvidenceInput {
  scope: QualityScope
  filter: QualityChecksFilter
  summary: { data?: QualitySummary; error?: ApiError; loading: boolean }
  checks: { data?: QualityCheckList; error?: ApiError; loading: boolean }
  detail: { data?: QualityCheckDetail; error?: ApiError; loading: boolean }
  evidence: { data?: QualityEvidence; error?: ApiError; loading: boolean }
  snapshot: QualitySnapshotState
  provenance: Provenance
}

const errText = (e: ApiError): string => `failed, ${e.code}${e.requestId ? `, request ${e.requestId}` : ''}`

function reqStatus(
  active: boolean,
  r: { data?: unknown; error?: ApiError; loading: boolean },
  inactiveLabel: string,
): string {
  if (!active) return inactiveLabel
  if (r.data !== undefined) return 'answered'
  if (r.error) return errText(r.error)
  return r.loading ? 'loading' : 'pending'
}

function provenanceFacts(provenance: Provenance): { label: string; value: string }[] {
  if (provenance === 'mock') {
    return [
      { label: 'Data mode', value: 'Offline fixture (synthetic execution evidence)' },
      {
        label: 'Fixture inventory source',
        value: `${QUALITY_FIXTURE.source_path} at ${QUALITY_FIXTURE.source_commit.slice(0, 7)}`,
      },
    ]
  }
  return [{ label: 'Data mode', value: 'Live DataPilot API (read-only GET)' }]
}

function snapshotFact(snapshot: QualitySnapshotState): { label: string; value: string } {
  if (snapshot.status === 'agreement') {
    return { label: 'Cross-request snapshot', value: 'Agreement across loaded endpoints' }
  }
  if (snapshot.status === 'disagreement') {
    const first = snapshot.disagreements[0]
    const detail = first?.comparison.status === 'disagreement' ? first.comparison.reason : 'Responses disagree.'
    return {
      label: 'Cross-request snapshot',
      value: `Disagreement (${snapshot.hasPublicationDrift ? 'publication drift' : snapshot.hasAvailabilityChange ? 'availability change' : snapshot.hasEvidenceDrift ? 'evidence drift' : 'inventory drift'}): ${detail}`,
    }
  }
  return {
    label: 'Cross-request snapshot',
    value:
      snapshot.pairs.length === 0
        ? 'Single response loaded (not yet compared across endpoints)'
        : 'Unknown (endpoints do not share a publication timestamp or retained digest; reconciliation totals are not merged into workspace scope)',
  }
}

function buildCheckDetailItem(
  detail: QualityCheckDetail,
  provenance: Provenance,
  snapshotNote?: string,
): EvidenceItem {
  const { definition: def, result } = detail
  const rawPath = `GET /api/v1/quality/checks/${encodeURIComponent(def.id)}  (answered)`
  const facts: { label: string; value: string }[] = [
    { label: 'Check ID', value: def.id },
    { label: 'Status', value: STATUS_LABELS[result.status] },
    { label: 'Dimension', value: DIMENSION_LABELS[def.dimension] },
    { label: 'Kind', value: KIND_LABELS[def.kind] },
    { label: 'Severity', value: SEVERITY_LABELS[def.severity] },
    { label: 'Gates publication', value: def.gates_publication ? 'Yes' : 'No (runtime observation)' },
    { label: 'Expected condition', value: def.expected },
    { label: 'Observed result', value: formatNullableText(result.observed, result.status === 'unavailable' ? 'Unavailable' : 'Not reported') },
    { label: 'Failure rows', value: formatFailureRows(result.failure_rows, result.status) },
    { label: 'Completed at', value: formatCompletedAt(result.completed_at, result.status) },
    { label: 'Evidence source', value: SOURCE_LABELS[def.source] },
    { label: 'Evidence reference', value: formatNullableText(result.evidence_ref, result.status === 'unavailable' ? 'Unavailable' : 'Not reported') },
    { label: 'Catalog objects', value: def.objects.join(', ') },
    ...(def.columns.length > 0 ? [{ label: 'Columns', value: def.columns.join(', ') }] : []),
    ...(def.dbt_name !== null ? [{ label: 'dbt test name', value: def.dbt_name }] : []),
    ...(def.dbt_unique_id !== null ? [{ label: 'dbt unique ID', value: def.dbt_unique_id }] : []),
    ...(result.reason !== null ? [{ label: 'Status reason', value: result.reason }] : []),
    { label: 'Evidence availability', value: AVAILABILITY_LABELS[detail.evidence_availability] },
    { label: 'Dataset version', value: formatNullableText(detail.dataset_version, 'Unavailable') },
    { label: 'Evidence digest', value: detail.evidence_digest ? shortDigest(detail.evidence_digest) : 'Not retained' },
    { label: 'Inventory origin', value: INVENTORY_ORIGIN_LABELS[detail.inventory_origin] },
    { label: 'Inventory digest', value: shortDigest(detail.inventory_digest) },
    ...(snapshotNote ? [{ label: 'Snapshot warning', value: snapshotNote }] : []),
    ...provenanceFacts(provenance),
  ]

  return {
    id: `check:${def.id}`,
    kind: KIND_LABELS[def.kind],
    title: def.name,
    value: STATUS_LABELS[result.status],
    summary: `${def.definition} Current status: ${STATUS_LABELS[result.status]} (${formatFailureRows(result.failure_rows, result.status)}).`,
    why:
      provenance === 'mock'
        ? `Expected: ${def.expected}. Offline fixture mode: check definition comes from the pinned inventory while outcomes are synthetic stand-ins (no live dbt execution or warehouse read).`
        : `Expected: ${def.expected}. Evidence comes from ${SOURCE_LABELS[def.source]}; no SQL text or composite score is fabricated by the client.`,
    facts,
    raw: [rawPath],
    provenance,
  }
}

function buildCheckListItem(
  item: QualityCheckItem,
  list: QualityCheckList,
  checksPath: string,
  provenance: Provenance,
): EvidenceItem {
  return {
    id: `check:${item.id}`,
    kind: KIND_LABELS[item.kind],
    title: item.name,
    value: STATUS_LABELS[item.status],
    summary: `${KIND_LABELS[item.kind]} in ${DIMENSION_LABELS[item.dimension]}: ${STATUS_LABELS[item.status]} (${formatFailureRows(item.failure_rows, item.status)}). Select this check to inspect its full definition and expected condition.`,
    facts: [
      { label: 'Check ID', value: item.id },
      { label: 'Status', value: STATUS_LABELS[item.status] },
      { label: 'Dimension', value: DIMENSION_LABELS[item.dimension] },
      { label: 'Severity', value: SEVERITY_LABELS[item.severity] },
      { label: 'Gates publication', value: item.gates_publication ? 'Yes' : 'No (runtime observation)' },
      { label: 'Failure rows', value: formatFailureRows(item.failure_rows, item.status) },
      { label: 'Completed at', value: formatCompletedAt(item.completed_at, item.status) },
      { label: 'Catalog objects', value: item.objects.join(', ') },
      { label: 'Evidence availability', value: AVAILABILITY_LABELS[list.evidence_availability] },
      { label: 'Dataset version', value: formatNullableText(list.dataset_version, 'Unavailable') },
      ...provenanceFacts(provenance),
    ],
    raw: [`GET ${checksPath}  (answered)`],
    provenance,
  }
}

/**
 * Builds the Horizon `EvidenceSource` for the Quality workspace from currently loaded validated
 * responses. Never invents SQL, composite scores, or execution claims; when `snapshot.suppressCombined`
 * is true, incompatible cross-endpoint details are withheld from the combined workspace scope while
 * independently valid responses remain inspectable on their own.
 */
export function qualityEvidence({
  scope,
  filter,
  summary,
  checks,
  detail,
  evidence,
  snapshot,
  provenance,
}: QualityEvidenceInput): EvidenceSource | undefined {
  const sum = summary.data
  if (!sum && !checks.data && !detail.data && !evidence.data) return undefined

  const checksPath = qualityChecksPath(filter, scope.page, scope.pageSize)
  const rawRequests = [
    `GET /api/v1/quality  (${reqStatus(true, summary, 'pending')})`,
    `GET ${checksPath}  (${reqStatus(scope.tab === 'checks', checks, 'inactive (Models & Reconciliation tab)')})`,
    ...(scope.check
      ? [`GET /api/v1/quality/checks/${encodeURIComponent(scope.check)}  (${reqStatus(true, detail, 'not selected')})`]
      : []),
    `GET /api/v1/quality/evidence  (${reqStatus(scope.tab === 'evidence', evidence, 'inactive (Checks tab)')})`,
  ]

  let scopeItem: EvidenceItem
  const items: Record<string, EvidenceItem> = {}

  if (sum) {
    const pub = sum.publication
    const evState = pub.evidence
    const posture = describeQualityPosture(sum)

    const scopeFacts: { label: string; value: string }[] = [
      { label: 'Posture', value: posture.label },
      { label: 'Evidence availability', value: AVAILABILITY_LABELS[evState.availability] },
      { label: 'Publication state', value: PUBLICATION_STATE_LABELS[pub.state] },
      ...(pub.dataset
        ? [
            { label: 'Dataset version', value: pub.dataset.dataset_version },
            { label: 'Dataset source', value: formatDatasetSource(pub.dataset.source) },
            { label: 'Published at', value: pub.dataset.published_at },
            { label: 'Coverage (end exclusive)', value: `${pub.dataset.coverage_start} to ${pub.dataset.coverage_end}` },
          ]
        : [{ label: 'Dataset version', value: 'Unavailable (publication not observed)' }]),
      {
        label: 'Retained completeness',
        value: evState.completeness ? COMPLETENESS_LABELS[evState.completeness] : 'Not retained',
      },
      ...(evState.rejection_code !== null ? [{ label: 'Rejection code', value: evState.rejection_code }] : []),
      ...(evState.evidence_digest !== null ? [{ label: 'Evidence digest', value: shortDigest(evState.evidence_digest) }] : []),
      ...(evState.invocation_id !== null ? [{ label: 'Invocation ID', value: evState.invocation_id }] : []),
      { label: 'Coverage (executed / declared)', value: `${formatInt(sum.coverage.executed)} / ${formatInt(sum.coverage.declared)}` },
      {
        label: 'Checks by status',
        value: `Passed ${formatInt(sum.by_status.passed)}, Failed ${formatInt(sum.by_status.failed)}, Errored ${formatInt(sum.by_status.errored)}, Skipped ${formatInt(sum.by_status.skipped)}, Not executed ${formatInt(sum.by_status.not_executed)}, Unavailable ${formatInt(sum.by_status.unavailable)}`,
      },
      { label: 'Reported failure rows', value: formatFailureRowsSummary(sum.failure_rows) },
      { label: 'Inventory origin', value: INVENTORY_ORIGIN_LABELS[sum.inventory_origin] },
      { label: 'Inventory digest', value: shortDigest(sum.inventory_digest) },
      { label: 'Schema version', value: sum.schema_version },
      snapshotFact(snapshot),
      ...provenanceFacts(provenance),
    ]

    // Only merge cross-endpoint reconciliation totals into scope when snapshots are confirmed in agreement.
    if (!snapshot.suppressCombined && evidence.data?.reconciliation_totals) {
      const t = evidence.data.reconciliation_totals
      scopeFacts.push({
        label: 'Source reconciliation',
        value: `${formatInt(t.reconciled_files)} of ${formatInt(t.files)} source files reconciled (${formatInt(t.retained_rows)} retained rows)`,
      })
    }

    scopeItem = {
      id: 'scope',
      kind: 'Quality summary',
      title: 'Data Quality Center',
      value: `${formatInt(sum.coverage.executed)} / ${formatInt(sum.coverage.declared)} executed`,
      summary: `${posture.detail} ${evState.explanation}`,
      why: `${sum.failure_rows.note} No composite score is computed, and unavailable or not-executed checks are never counted as passing.`,
      facts: scopeFacts,
      raw: rawRequests,
      provenance,
    }

    for (const dim of Object.keys(sum.by_dimension) as QualityDimension[]) {
      const counts = sum.by_dimension[dim]
      if (!counts) continue
      items[`dimension:${dim}`] = {
        id: `dimension:${dim}`,
        kind: 'Quality dimension',
        title: DIMENSION_LABELS[dim],
        value: `${formatInt(counts.passed)} / ${formatInt(counts.declared)} passed`,
        summary: `${formatInt(counts.declared)} declared checks in ${DIMENSION_LABELS[dim]}: ${formatInt(counts.passed)} passed, ${formatInt(counts.failed)} failed, ${formatInt(counts.unavailable)} unavailable.`,
        why: 'Counts reflect explicit denominators from GET /api/v1/quality; unavailable checks are never folded into passed.',
        facts: [
          { label: 'Declared', value: formatInt(counts.declared) },
          { label: 'Passed', value: formatInt(counts.passed) },
          { label: 'Failed', value: formatInt(counts.failed) },
          { label: 'Errored', value: formatInt(counts.errored) },
          { label: 'Skipped', value: formatInt(counts.skipped) },
          { label: 'Not executed', value: formatInt(counts.not_executed) },
          { label: 'Unavailable', value: formatInt(counts.unavailable) },
          { label: 'Evidence availability', value: AVAILABILITY_LABELS[evState.availability] },
          ...provenanceFacts(provenance),
        ],
        raw: ['GET /api/v1/quality  (answered)'],
        provenance,
      }
    }
  } else {
    scopeItem = {
      id: 'scope',
      kind: 'Quality summary',
      title: 'Data Quality Center',
      value: summary.error ? 'Summary unavailable' : 'Loading summary',
      summary: summary.error
        ? `GET /api/v1/quality failed (${summary.error.code}). Independently loaded check and evidence responses remain inspectable below.`
        : 'Quality summary is loading while other loaded responses remain independently inspectable.',
      facts: [
        { label: 'Quality summary', value: summary.error ? errText(summary.error) : 'Loading' },
        snapshotFact(snapshot),
        ...provenanceFacts(provenance),
      ],
      raw: rawRequests,
      provenance,
    }
  }

  if (checks.data) {
    for (const item of checks.data.items) {
      items[`check:${item.id}`] = buildCheckListItem(item, checks.data, checksPath, provenance)
    }
  }

  if (detail.data) {
    const pairDisagreement = snapshot.disagreementFor.detail
    const detailCmp = snapshot.againstSummary.detail
    const note =
      pairDisagreement?.comparison.status === 'disagreement'
        ? `Differs from ${pairDisagreement.left === 'detail' ? pairDisagreement.right : pairDisagreement.left} (${pairDisagreement.comparison.reason})`
        : sum && detailCmp.status === 'unknown'
          ? detailCmp.reason
          : undefined
    items[`check:${detail.data.definition.id}`] = buildCheckDetailItem(detail.data, provenance, note)
  }

  if (evidence.data) {
    const ev = evidence.data
    const evRaw = ['GET /api/v1/quality/evidence  (answered)']
    const pairDisagreement = snapshot.disagreementFor.evidence
    const evCmp = snapshot.againstSummary.evidence
    const evNote =
      pairDisagreement?.comparison.status === 'disagreement'
        ? `Differs from ${pairDisagreement.left === 'evidence' ? pairDisagreement.right : pairDisagreement.left} (${pairDisagreement.comparison.reason})`
        : sum && evCmp.status === 'unknown'
          ? evCmp.reason
          : undefined

    if (ev.identity) {
      const id = ev.identity
      const eligible = isPublicationEligibleEvidence(ev)
      items['evidence:publication'] = {
        id: 'evidence:publication',
        kind: 'Publication evidence',
        title: 'Retained execution identity',
        value: `Batch ${formatInt(id.batch_id)}`,
        summary:
          provenance === 'mock'
            ? `Synthetic fixture stand-in (no live dbt command was executed). Fixture identity uses dbt ${id.dbt_version} and invocation ${id.invocation_id}.`
            : `${ev.publication.evidence.explanation} Recorded by dbt ${id.dbt_version} for invocation ${id.invocation_id}.`,
        why:
          provenance === 'mock'
            ? 'Offline fixture mode: synthetic execution identity modeled on the backend contract; no live dbt execution or warehouse read occurred.'
            : 'Execution provenance is tied to the exact dataset_version, archive_sha256, definitions_revision, and inventory_digest. Digests establish integrity, not cryptographic authenticity.',
        facts: [
          { label: 'Dataset version', value: id.dataset_version },
          { label: 'Dataset source', value: formatDatasetSource(id.source) },
          { label: 'Batch ID', value: formatInt(id.batch_id) },
          { label: 'Invocation ID', value: id.invocation_id },
          { label: 'dbt version', value: id.dbt_version },
          { label: 'Generated at', value: id.generated_at },
          { label: 'Invocation started at', value: formatNullableText(id.invocation_started_at, 'Not reported') },
          { label: 'Archive SHA-256', value: shortDigest(id.archive_sha256) },
          { label: 'Definitions revision', value: shortDigest(id.definitions_revision) },
          { label: 'Inventory digest', value: shortDigest(id.inventory_digest) },
          { label: 'Schema version', value: id.schema_version },
          {
            label: 'Models & reconciliation',
            value: eligible
              ? 'All recorded models succeeded and 9/9 source files reconciled (check gates reported separately)'
              : 'Incomplete or failed model/reconciliation evidence',
          },
          ...(evNote ? [{ label: 'Snapshot warning', value: evNote }] : []),
          ...provenanceFacts(provenance),
        ],
        raw: evRaw,
        provenance,
      }
    } else {
      items['evidence:publication'] = {
        id: 'evidence:publication',
        kind: 'Publication evidence',
        title: AVAILABILITY_LABELS[ev.publication.evidence.availability],
        value: 'No retained record',
        summary: ev.publication.evidence.explanation,
        facts: [
          { label: 'Evidence availability', value: AVAILABILITY_LABELS[ev.publication.evidence.availability] },
          { label: 'Publication state', value: PUBLICATION_STATE_LABELS[ev.publication.state] },
          { label: 'Dataset version', value: formatNullableText(ev.publication.dataset?.dataset_version ?? null, 'Unavailable') },
          ...(ev.publication.evidence.rejection_code !== null
            ? [{ label: 'Rejection code', value: ev.publication.evidence.rejection_code }]
            : []),
          ...(evNote ? [{ label: 'Snapshot warning', value: evNote }] : []),
          ...provenanceFacts(provenance),
        ],
        raw: evRaw,
        provenance,
      }
    }

    for (const model of ev.models) {
      items[`model:${model.object_id}`] = {
        id: `model:${model.object_id}`,
        kind: 'Model execution',
        title: model.object_id,
        value: MODEL_STATUS_LABELS[model.status],
        summary:
          provenance === 'mock'
            ? `Synthetic fixture stand-in for ${model.object_id}: ${MODEL_STATUS_LABELS[model.status]} (no live dbt run was executed).`
            : `Model ${model.object_id} recorded status ${MODEL_STATUS_LABELS[model.status]} in retained execution evidence for this publication.`,
        why:
          provenance === 'mock'
            ? 'Offline fixture mode: simulated model execution status derived from the pinned quality inventory; no live dbt run_results artifact was read.'
            : 'Model status is recorded directly from dbt run_results for this exact publication invocation.',
        facts: [
          { label: 'Catalog object', value: model.object_id },
          { label: 'Execution status', value: MODEL_STATUS_LABELS[model.status] },
          {
            label: 'Completed at',
            value: model.completed_at ?? (model.status === 'not_executed' ? 'Not executed' : 'Not recorded'),
          },
          { label: 'Manifest reference', value: formatNullableText(model.evidence_ref, 'Not reported') },
          ...(ev.identity ? [{ label: 'Invocation ID', value: ev.identity.invocation_id }] : []),
          ...(evNote ? [{ label: 'Snapshot warning', value: evNote }] : []),
          ...provenanceFacts(provenance),
        ],
        raw: evRaw,
        provenance,
      }
    }

    if (ev.reconciliation_totals) {
      const t = ev.reconciliation_totals
      items['reconciliation:totals'] = {
        id: 'reconciliation:totals',
        kind: 'Source reconciliation',
        title: 'Reconciliation totals',
        value: `${formatInt(t.reconciled_files)} / ${formatInt(t.files)} reconciled`,
        summary: `${formatInt(t.reconciled_files)} of ${formatInt(t.files)} source files reconciled across ledger (${formatInt(t.ledger_rows)}), Bronze (${formatInt(t.bronze_rows)}), and Silver retained (${formatInt(t.retained_rows)}) row counts.`,
        why:
          provenance === 'mock'
            ? 'Offline fixture mode: synthetic reconciliation totals for demonstration; no warehouse candidate.reconciliation table was read.'
            : 'Totals sum the per-file rows recorded from candidate.reconciliation at publication time; reconciliation predicates are never recomputed in the browser.',
        facts: [
          { label: 'Source files', value: formatInt(t.files) },
          { label: 'Reconciled files', value: formatInt(t.reconciled_files) },
          { label: 'Ledger rows', value: formatInt(t.ledger_rows) },
          { label: 'Bronze rows', value: formatInt(t.bronze_rows) },
          { label: 'Retained Silver rows', value: formatInt(t.retained_rows) },
          ...(evNote ? [{ label: 'Snapshot warning', value: evNote }] : []),
          ...provenanceFacts(provenance),
        ],
        raw: evRaw,
        provenance,
      }
    }

    for (const row of ev.reconciliation) {
      items[`reconciliation:${row.source_file}`] = {
        id: `reconciliation:${row.source_file}`,
        kind: 'Source reconciliation row',
        title: row.source_file,
        value: row.reconciled ? 'Reconciled' : 'Not reconciled',
        summary: `${row.source_file}: ledger ${formatInt(row.ledger_rows)}, Bronze ${formatInt(row.bronze_rows)}, retained ${formatInt(row.retained_rows)} (${row.reconciled ? 'reconciled' : 'not reconciled'}).`,
        why:
          provenance === 'mock'
            ? 'Offline fixture mode: synthetic per-file reconciliation counts; no warehouse candidate.reconciliation table was read.'
            : 'Recorded verbatim from candidate.reconciliation during publication; never recomputed from client counts.',
        facts: [
          { label: 'Source file', value: row.source_file },
          { label: 'Ledger rows', value: formatInt(row.ledger_rows) },
          { label: 'Bronze rows', value: formatInt(row.bronze_rows) },
          { label: 'Retained Silver rows', value: formatInt(row.retained_rows) },
          { label: 'Reconciled', value: row.reconciled ? 'Yes' : 'No' },
          ...(evNote ? [{ label: 'Snapshot warning', value: evNote }] : []),
          ...provenanceFacts(provenance),
        ],
        raw: evRaw,
        provenance,
      }
    }
  }

  return { scope: scopeItem, items }
}
