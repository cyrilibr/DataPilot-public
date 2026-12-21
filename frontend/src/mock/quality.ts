import { ApiError } from '../api/errors'
import {
  QUALITY_AVAILABILITIES,
  QUALITY_CHECK_ID,
  QUALITY_DIMENSIONS,
  QUALITY_EXECUTED_STATUSES,
  QUALITY_ID_MAX,
  QUALITY_KINDS,
  QUALITY_OBJECT_ID,
  QUALITY_PAGE_MAX,
  QUALITY_PAGE_SIZE_MAX,
  QUALITY_PUBLISHER_REF,
  QUALITY_SCHEMA_VERSION,
  QUALITY_SOURCE_FILES,
  QUALITY_STATUSES,
  type QualityAvailability,
  type QualityCheckDefinition,
  type QualityCheckDetail,
  type QualityCheckList,
  type QualityCheckResult,
  type QualityChecksFilter,
  type QualityDataset,
  type QualityDimension,
  type QualityDimensionCounts,
  type QualityEvidence,
  type QualityIdentity,
  type QualityInventory,
  type QualityInventoryOrigin,
  type QualityLegend,
  type QualityModelExecution,
  type QualityPublication,
  type QualityReconciliationRow,
  type QualityStatusCounts,
  type QualitySummary,
  type QualityTransport,
} from '../api/quality-types'

// FIXTURE PROVENANCE.
// `quality.inventory.json` is copied verbatim from `warehouse/quality_inventory.json` at accepted backend commit
// `3d887cb25f95a405bb80ef2571a7cb27adc37a26`.
// All execution evidence, timestamps, and reconciliation counts returned by `createMockQualityApi` are SYNTHETIC
// stand-in data derived from `tests/quality_scenarios.py` and `contracts/openapi.yaml`; no live warehouse or Olist
// execution was read.
export const QUALITY_FIXTURE = {
  source_commit: '3d887cb25f95a405bb80ef2571a7cb27adc37a26',
  source_tree: 'd07b0c6d5585696b2243e3ad311a58c07434a6e1',
  source_path: 'warehouse/quality_inventory.json',
  source_blob: 'b2b3ef6640e125fdc911419f929e3628bcaa8917',
  generated_with:
    'python -m backend.quality_collect --manifest <real dbt 1.10.15 parse> --catalog <DP-06A catalog> --out warehouse/quality_inventory.json (packaged at 3d887cb)',
  schema_version: QUALITY_SCHEMA_VERSION,
  inventory_digest: '0bd7335b3c22a33b95a125fc3f03e65acf79f92acd3713c29df43efd507ea630',
  inventory_sha256: '38b693269c01be0cfb745f56f69ed9eca1239e6ef56001dca381409020dd20f8',
  bytes: 31613,
  checks: 59,
  models: 22,
  execution_evidence: 'synthetic_fixture_only',
} as const

export const loadQualityInventory = async (): Promise<QualityInventory> =>
  (await import('./quality.inventory.json')).default as unknown as QualityInventory

export const QUALITY_LEGEND: QualityLegend = {
  passed: 'A recorded execution found no violation.',
  failed: 'A recorded execution found violations (or a warn-severity result).',
  errored: 'The check could not run to a verdict.',
  skipped: 'dbt skipped the check, usually because an upstream model failed.',
  not_executed: 'The retained evidence has no result for this declared check.',
  unavailable: 'No trusted evidence is available for this publication. Never read as passing.',
}

export const QUALITY_EXPLANATIONS: Record<QualityAvailability, string> = {
  retained: 'Validated, eligible execution evidence is retained for this exact dataset version.',
  not_retained:
    'This dataset version was published before evidence retention. Historical execution results cannot be reconstructed and are not shown.',
  not_installed: 'Quality evidence retention is not installed in this database (infra/quality.sql has not been applied).',
  unobserved: 'The published dataset could not be observed, so no evidence can be matched to it.',
  unavailable: 'The stored evidence could not be read; it is not shown.',
  invalid: 'Stored evidence exists but failed validation or belongs to another publication; it is not shown.',
  incompatible: 'Stored evidence uses a schema version this server does not understand; it is not interpreted.',
}

const FAILURE_ROWS_NOTE =
  'Rows returned by dbt test queries, summed over checks that reported a count. Not distinct customers or orders; one record can fail several checks.'

const SYNTHETIC_ARCHIVE = 'a'.repeat(64)
const SYNTHETIC_REVISION = 'b'.repeat(64)
const SYNTHETIC_VERSION = `synthetic-${SYNTHETIC_ARCHIVE}-${SYNTHETIC_REVISION}`
const SYNTHETIC_FOREIGN_VERSION = `synthetic-${'9'.repeat(64)}-${SYNTHETIC_REVISION}`
const HISTORICAL_OLIST_VERSION =
  'olist-967e41e04fc306fe604e2a693f488995a8b41e5047418f8a5c8e4abd6deca784-0def5d726df3ab982150d44b4d47fe7ff36a4bfdbee6a567e57cec29c8b2384a'
const SYNTHETIC_INVOCATION = '11111111-1111-4111-8111-111111111111'
const SYNTHETIC_EVIDENCE_DIGEST = 'd69fd310050e64ad00ad80e3ccca1785c25aa198ade62d4e73c16586609cbf9e'
const SYNTHETIC_DBT_VERSION = '1.10.15'
const SYNTHETIC_PUBLISHED_AT = '2020-01-10T00:00:00Z'
const SYNTHETIC_STARTED_AT = '2026-12-15T09:59:00Z'
const SYNTHETIC_COMPLETED_AT = '2026-12-15T10:00:02Z'
const SYNTHETIC_GENERATED_AT = '2026-12-15T10:05:00Z'

export const QUALITY_SCENARIOS = [
  ...QUALITY_AVAILABILITIES,
  'retained_runtime_failed',
  'invalid_identity',
  'error',
  'service_unavailable',
  'slow',
] as const

export type QualityScenario = (typeof QUALITY_SCENARIOS)[number]

interface ScenarioContext {
  availability: QualityAvailability
  inventoryOrigin: QualityInventoryOrigin
  publication: QualityPublication
  identity: QualityIdentity | null
  models: QualityModelExecution[]
  reconciliation: QualityReconciliationRow[]
  rows: Array<{ definition: QualityCheckDefinition; result: QualityCheckResult }>
}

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

const rid = 'demo-quality-01'
const invalid = () => new ApiError(422, 'VALIDATION_ERROR', 'Check path and query parameters.', rid)
const missing = () => new ApiError(404, 'NOT_FOUND', 'No such quality check.', rid)

function emptyStatusCounts(): QualityStatusCounts {
  return { passed: 0, failed: 0, errored: 0, skipped: 0, not_executed: 0, unavailable: 0 }
}

/** Port of `backend/quality.py: summarize`. Computes explicit denominators without hardcoded inventory counts. */
export function summarizeQualityRows(
  rows: readonly { definition: QualityCheckDefinition; result: QualityCheckResult }[],
): Pick<QualitySummary, 'declared' | 'by_status' | 'by_dimension' | 'coverage' | 'failure_rows'> {
  const by_status = emptyStatusCounts()
  const by_dimension: Partial<Record<QualityDimension, QualityDimensionCounts>> = {}
  let sumOfReportedRows = 0
  let reportedForChecks = 0

  for (const { definition, result } of rows) {
    by_status[result.status] += 1
    let dim = by_dimension[definition.dimension]
    if (!dim) {
      dim = { declared: 0, ...emptyStatusCounts() }
      by_dimension[definition.dimension] = dim
    }
    dim.declared += 1
    dim[result.status] += 1
    if (result.failure_rows !== null) {
      sumOfReportedRows += result.failure_rows
      reportedForChecks += 1
    }
  }

  const sortedByDimension: Partial<Record<QualityDimension, QualityDimensionCounts>> = {}
  for (const key of (Object.keys(by_dimension) as QualityDimension[]).sort()) {
    sortedByDimension[key] = by_dimension[key]
  }

  const executed = QUALITY_EXECUTED_STATUSES.reduce((acc, s) => acc + by_status[s], 0)
  return {
    declared: rows.length,
    by_status,
    by_dimension: sortedByDimension,
    coverage: { executed, declared: rows.length },
    failure_rows: {
      sum_of_reported_rows: sumOfReportedRows,
      reported_for_checks: reportedForChecks,
      note: FAILURE_ROWS_NOTE,
    },
  }
}

function syntheticDataset(
  dataset_version: string,
  source: string,
  coverage_start = '2020-01-01',
  coverage_end = '2020-01-10',
): QualityDataset {
  return { dataset_version, source, published_at: SYNTHETIC_PUBLISHED_AT, coverage_start, coverage_end }
}

function runtimeCheckResult(
  def: QualityCheckDefinition,
  dataset: QualityDataset | null,
  availability: QualityAvailability,
  failedViewCheckId?: string,
): QualityCheckResult {
  if (dataset === null) {
    return {
      check_id: def.id,
      status: 'unavailable',
      observed: null,
      failure_rows: null,
      completed_at: null,
      evidence_ref: null,
      reason: availability,
    }
  }
  if (def.id === 'dq.runtime.coverage_range') {
    const ok = dataset.coverage_end > dataset.coverage_start
    return {
      check_id: def.id,
      status: ok ? 'passed' : 'failed',
      observed: `${dataset.coverage_start}..${dataset.coverage_end} (end exclusive)`,
      failure_rows: null,
      completed_at: null,
      evidence_ref: null,
      reason: null,
    }
  }
  const ok = def.id !== failedViewCheckId
  return {
    check_id: def.id,
    status: ok ? 'passed' : 'failed',
    observed: ok ? 'columns equal the catalog' : 'columns differ from the catalog',
    failure_rows: null,
    completed_at: null,
    evidence_ref: null,
    reason: null,
  }
}

function retainedCheckResult(def: QualityCheckDefinition): QualityCheckResult {
  if (def.kind === 'publisher_gate') {
    return {
      check_id: def.id,
      status: 'passed',
      observed: 'passed in publication transaction',
      failure_rows: null,
      completed_at: null,
      evidence_ref: QUALITY_PUBLISHER_REF,
      reason: null,
    }
  }
  return {
    check_id: def.id,
    status: 'passed',
    observed: '0 failing rows',
    failure_rows: 0,
    completed_at: SYNTHETIC_COMPLETED_AT,
    evidence_ref: def.dbt_unique_id,
    reason: null,
  }
}

function unavailableCheckResult(def: QualityCheckDefinition, availability: QualityAvailability): QualityCheckResult {
  return {
    check_id: def.id,
    status: 'unavailable',
    observed: null,
    failure_rows: null,
    completed_at: null,
    evidence_ref: null,
    reason: availability,
  }
}

function buildScenario(inventory: QualityInventory, scenario: QualityScenario): ScenarioContext {
  const effective: Exclude<QualityScenario, 'error' | 'service_unavailable' | 'slow'> =
    scenario === 'error' || scenario === 'service_unavailable' || scenario === 'slow' ? 'retained' : scenario

  let availability: QualityAvailability
  let rejectionCode: string | null = null
  let dataset: QualityDataset | null
  let failedViewCheckId: string | undefined

  switch (effective) {
    case 'retained':
      availability = 'retained'
      dataset = syntheticDataset(SYNTHETIC_VERSION, 'synthetic')
      break
    case 'retained_runtime_failed':
      availability = 'retained'
      dataset = syntheticDataset(SYNTHETIC_VERSION, 'synthetic')
      failedViewCheckId = 'dq.runtime.columns_v_dataset'
      break
    case 'not_retained':
      availability = 'not_retained'
      dataset = syntheticDataset(HISTORICAL_OLIST_VERSION, 'olist')
      break
    case 'not_installed':
      availability = 'not_installed'
      dataset = syntheticDataset(SYNTHETIC_VERSION, 'synthetic')
      break
    case 'unobserved':
      availability = 'unobserved'
      dataset = null
      break
    case 'unavailable':
      availability = 'unavailable'
      rejectionCode = 'read_failed'
      dataset = syntheticDataset(SYNTHETIC_VERSION, 'synthetic')
      break
    case 'invalid':
      availability = 'invalid'
      rejectionCode = 'stale_or_foreign'
      dataset = syntheticDataset(SYNTHETIC_FOREIGN_VERSION, 'synthetic')
      break
    case 'invalid_identity':
      availability = 'invalid'
      rejectionCode = 'identity_malformed'
      dataset = syntheticDataset('weird', 'weird', '2020-01-10', '2020-01-01')
      break
    case 'incompatible':
      availability = 'incompatible'
      rejectionCode = 'schema_version'
      dataset = syntheticDataset(SYNTHETIC_VERSION, 'synthetic')
      break
  }

  const isRetained = availability === 'retained'
  const inventoryOrigin: QualityInventoryOrigin = isRetained ? 'publication' : 'current_build'
  const publication: QualityPublication = {
    state: dataset === null ? 'not_observed' : 'observed',
    dataset,
    evidence: {
      availability,
      explanation: QUALITY_EXPLANATIONS[availability],
      rejection_code: rejectionCode,
      completeness: isRetained ? 'complete' : null,
      evidence_digest: isRetained ? SYNTHETIC_EVIDENCE_DIGEST : null,
      invocation_id: isRetained ? SYNTHETIC_INVOCATION : null,
    },
  }

  const rows = inventory.checks.map((definition) => ({
    definition,
    result:
      definition.source === 'runtime_observation'
        ? runtimeCheckResult(definition, dataset, availability, failedViewCheckId)
        : isRetained
          ? retainedCheckResult(definition)
          : unavailableCheckResult(definition, availability),
  }))

  const identity: QualityIdentity | null = isRetained
    ? {
        dataset_version: SYNTHETIC_VERSION,
        source: 'synthetic',
        archive_sha256: SYNTHETIC_ARCHIVE,
        definitions_revision: SYNTHETIC_REVISION,
        batch_id: 1,
        invocation_id: SYNTHETIC_INVOCATION,
        dbt_version: SYNTHETIC_DBT_VERSION,
        generated_at: SYNTHETIC_GENERATED_AT,
        invocation_started_at: SYNTHETIC_STARTED_AT,
        schema_version: QUALITY_SCHEMA_VERSION,
        inventory_digest: inventory.inventory_digest,
      }
    : null

  const models: QualityModelExecution[] = isRetained
    ? inventory.models.map((m) => ({
        object_id: m.object_id,
        status: 'success',
        completed_at: SYNTHETIC_COMPLETED_AT,
        evidence_ref: m.unique_id,
      }))
    : []

  const reconciliation: QualityReconciliationRow[] = isRetained
    ? QUALITY_SOURCE_FILES.map((source_file, i) => ({
        source_file,
        ledger_rows: 5 + i,
        bronze_rows: 5 + i,
        retained_rows: 5 + i,
        reconciled: true,
      }))
    : []

  return { availability, inventoryOrigin, publication, identity, models, reconciliation, rows }
}

/**
 * Fixture Quality transport implementing `QualityTransport` for all seven backend availability states plus
 * degraded runtime/identity and HTTP error scenarios.
 */
export function createMockQualityApi(
  scenario: QualityScenario = 'retained',
  opts: { latency?: number; inventory?: QualityInventory } = {},
): QualityTransport {
  const latency = scenario === 'slow' ? 2500 : (opts.latency ?? 280)
  let loaded: Promise<QualityInventory> | undefined
  const getInventory = () =>
    opts.inventory
      ? Promise.resolve(structuredClone(opts.inventory))
      : (loaded ??= loadQualityInventory().then((inv) => structuredClone(inv)))

  const guard = async (signal?: AbortSignal) => {
    await wait(latency, signal)
    if (scenario === 'service_unavailable') {
      throw new ApiError(503, 'DATA_UNAVAILABLE', 'Quality definitions are temporarily unavailable.', rid)
    }
    if (scenario === 'error') {
      throw new ApiError(500, 'INTERNAL_ERROR', 'An unexpected error occurred.', rid)
    }
  }

  const headerOf = (inv: QualityInventory, ctx: ScenarioContext) => ({
    inventory_digest: inv.inventory_digest,
    inventory_origin: ctx.inventoryOrigin,
    dataset_version: ctx.publication.dataset?.dataset_version ?? null,
    evidence_digest: ctx.publication.evidence.evidence_digest,
    evidence_availability: ctx.availability,
  })

  return {
    async getSummary(signal) {
      await guard(signal)
      const inv = await getInventory()
      const ctx = buildScenario(inv, scenario)
      const summary: QualitySummary = {
        schema_version: QUALITY_SCHEMA_VERSION,
        inventory_digest: inv.inventory_digest,
        inventory_origin: ctx.inventoryOrigin,
        publication: ctx.publication,
        ...summarizeQualityRows(ctx.rows),
        legend: QUALITY_LEGEND,
      }
      return structuredClone(summary)
    },

    async listChecks(filter: QualityChecksFilter, page, pageSize, signal) {
      await guard(signal)
      if (!Number.isInteger(page) || page < 1 || page > QUALITY_PAGE_MAX) throw invalid()
      if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > QUALITY_PAGE_SIZE_MAX) throw invalid()
      if (filter.dimension !== undefined && !QUALITY_DIMENSIONS.includes(filter.dimension)) throw invalid()
      if (filter.status !== undefined && !QUALITY_STATUSES.includes(filter.status)) throw invalid()
      if (filter.kind !== undefined && !QUALITY_KINDS.includes(filter.kind)) throw invalid()
      if (
        filter.object_id !== undefined &&
        (filter.object_id.length > QUALITY_ID_MAX || !QUALITY_OBJECT_ID.test(filter.object_id))
      ) {
        throw invalid()
      }

      const inv = await getInventory()
      const ctx = buildScenario(inv, scenario)
      const filtered = ctx.rows.filter(
        ({ definition, result }) =>
          (filter.dimension === undefined || definition.dimension === filter.dimension) &&
          (filter.status === undefined || result.status === filter.status) &&
          (filter.kind === undefined || definition.kind === filter.kind) &&
          (filter.object_id === undefined || definition.objects.includes(filter.object_id)),
      )
      const start = (page - 1) * pageSize
      const list: QualityCheckList = {
        ...headerOf(inv, ctx),
        page,
        page_size: pageSize,
        total_items: filtered.length,
        items: filtered.slice(start, start + pageSize).map(({ definition, result }) => ({
          id: definition.id,
          name: definition.name,
          dimension: definition.dimension,
          kind: definition.kind,
          severity: definition.severity,
          gates_publication: definition.gates_publication,
          objects: definition.objects,
          status: result.status,
          failure_rows: result.failure_rows,
          completed_at: result.completed_at,
        })),
      }
      return structuredClone(list)
    },

    async getCheck(checkId, signal) {
      await guard(signal)
      if (checkId.length > QUALITY_ID_MAX || !QUALITY_CHECK_ID.test(checkId)) throw invalid()
      const inv = await getInventory()
      const ctx = buildScenario(inv, scenario)
      const found = ctx.rows.find(({ definition }) => definition.id === checkId)
      if (!found) throw missing()
      const detail: QualityCheckDetail = {
        ...headerOf(inv, ctx),
        definition: found.definition,
        result: found.result,
      }
      return structuredClone(detail)
    },

    async getEvidence(signal) {
      await guard(signal)
      const inv = await getInventory()
      const ctx = buildScenario(inv, scenario)
      const evidence: QualityEvidence =
        ctx.identity === null
          ? {
              publication: ctx.publication,
              identity: null,
              models: [],
              reconciliation: [],
              reconciliation_totals: null,
            }
          : {
              publication: ctx.publication,
              identity: ctx.identity,
              models: ctx.models,
              reconciliation: ctx.reconciliation,
              reconciliation_totals: {
                files: ctx.reconciliation.length,
                reconciled_files: ctx.reconciliation.filter((r) => r.reconciled).length,
                ledger_rows: ctx.reconciliation.reduce((acc, r) => acc + r.ledger_rows, 0),
                bronze_rows: ctx.reconciliation.reduce((acc, r) => acc + r.bronze_rows, 0),
                retained_rows: ctx.reconciliation.reduce((acc, r) => acc + r.retained_rows, 0),
              },
            }
      return structuredClone(evidence)
    },
  }
}
