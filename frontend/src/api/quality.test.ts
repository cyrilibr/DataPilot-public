import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { instantMicros, isDate, sameInstant } from '../lib/dates'
import { createApi } from './config'
import { ApiError } from './errors'
import { createHttpQualityApi } from './http'
import {
  QUALITY_AVAILABILITIES,
  QUALITY_SCHEMA_VERSION,
  QUALITY_SOURCE_FILES,
  type QualityAvailability,
  type QualityCheckDetail,
  type QualityCheckList,
  type QualityEvidence,
  type QualityInventory,
  type QualitySummary,
} from './quality-types'
import {
  allDeclaredChecksPassed,
  compareQualitySnapshots,
  hasCompleteRetainedEvidence,
  hasRetainedEvidence,
  isPublicationEligibleEvidence,
  parseQualityCheckDetail,
  parseQualityCheckList,
  parseQualityEvidence,
  parseQualityInventory,
  parseQualitySummary,
  sameQualitySnapshot,
  snapshotIdentityOf,
  validatedQuality,
} from './quality-validate'
import {
  QUALITY_FIXTURE,
  createMockQualityApi,
  loadQualityInventory,
  type QualityScenario,
} from '../mock/quality'

const mock = (scenario: QualityScenario = 'retained', inventory?: QualityInventory) =>
  createMockQualityApi(scenario, { latency: 0, inventory })
const api = (scenario: QualityScenario = 'retained', inventory?: QualityInventory) =>
  validatedQuality(mock(scenario, inventory))
const clone = <T,>(v: T): T => structuredClone(v)
const errMsg = (fn: () => unknown): string => {
  try {
    fn()
  } catch (e) {
    expect(e).toBeInstanceOf(ApiError)
    expect((e as ApiError).code).toBe('BAD_RESPONSE')
    return (e as ApiError).message
  }
  throw new Error('expected BAD_RESPONSE error')
}

const canon = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(canon)
    : v && typeof v === 'object'
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])]))
      : v

let inventory: QualityInventory
beforeAll(async () => {
  inventory = await loadQualityInventory()
})

const TEST_DIR = dirname(fileURLToPath(import.meta.url))

describe('fixture integrity and provenance', () => {
  test('quality.inventory.json matches the pinned backend artifact bytes, sha256 and canonical inventory_digest', () => {
    const fixturePath = resolve(TEST_DIR, '../mock/quality.inventory.json')
    const rawBytes = readFileSync(fixturePath)
    expect(rawBytes.length).toBe(QUALITY_FIXTURE.bytes)
    expect(rawBytes[rawBytes.length - 1]).toBe(0x0a)
    expect(createHash('sha256').update(rawBytes).digest('hex')).toBe(QUALITY_FIXTURE.inventory_sha256)

    const parsed = parseQualityInventory(inventory)
    const canonicalBody = JSON.stringify(canon({ ...parsed, inventory_digest: '' }))
    expect(createHash('sha256').update(canonicalBody).digest('hex')).toBe(parsed.inventory_digest)
    expect(parsed.inventory_digest).toBe(QUALITY_FIXTURE.inventory_digest)
    expect(parsed.checks).toHaveLength(QUALITY_FIXTURE.checks)
    expect(parsed.models).toHaveLength(QUALITY_FIXTURE.models)
    expect(QUALITY_FIXTURE.source_commit).toBe('3d887cb25f95a405bb80ef2571a7cb27adc37a26')
    expect(QUALITY_FIXTURE.execution_evidence).toBe('synthetic_fixture_only')
  })

  test('every object association in quality.inventory.json names an object in the DP-06A catalog fixture', () => {
    const catalogPath = resolve(TEST_DIR, '../mock/catalog.snapshot.json')
    const catalog = JSON.parse(readFileSync(catalogPath, 'utf8')) as { objects: Array<{ id: string }> }
    const known = new Set(catalog.objects.map((o) => o.id))
    for (const c of inventory.checks) {
      for (const oid of c.objects) expect(known.has(oid)).toBe(true)
    }
    for (const m of inventory.models) {
      expect(known.has(m.object_id)).toBe(true)
    }
  })
})

describe('microsecond timestamp utility and snapshot equivalence', () => {
  test('treats equivalent timezone offsets as the exact same instant', () => {
    const utc = instantMicros('2020-01-10T00:00:00Z')
    expect(utc).toBeDefined()
    expect(instantMicros('2020-01-10T00:00:00+00:00')).toBe(utc)
    expect(instantMicros('2020-01-10T00:00:00-00:00')).toBe(utc)
    expect(instantMicros('2020-01-10T01:00:00+01:00')).toBe(utc)
    expect(instantMicros('2020-01-09T19:00:00-05:00')).toBe(utc)
    expect(instantMicros('2020-01-10T05:30:00+05:30')).toBe(utc)
    expect(sameInstant('2020-01-10T00:00:00Z', '2020-01-10T01:00:00+01:00')).toBe(true)
    expect(sameInstant('2020-01-10T00:00:00.123456Z', '2020-01-09T19:00:00.123456-05:00')).toBe(true)
  })

  test('distinguishes a one-microsecond difference that Date.parse collapses to equal milliseconds', () => {
    const a = '2020-01-10T00:00:00.000001Z'
    const b = '2020-01-10T00:00:00.000002Z'
    expect(Date.parse(a)).toBe(Date.parse(b))
    expect(instantMicros(b)! - instantMicros(a)!).toBe(1n)
    expect(sameInstant(a, b)).toBe(false)
  })

  test('treats equivalent fractional precision representations as identical instants', () => {
    const whole = instantMicros('2020-01-10T00:00:00Z')
    expect(instantMicros('2020-01-10T00:00:00.0Z')).toBe(whole)
    expect(instantMicros('2020-01-10T00:00:00.000Z')).toBe(whole)
    expect(instantMicros('2020-01-10T00:00:00.000000Z')).toBe(whole)
    expect(sameInstant('2020-01-10T00:00:00.5Z', '2020-01-10T00:00:00.500000Z')).toBe(true)
    expect(sameInstant('2020-01-10T00:00:00.12Z', '2020-01-10T01:00:00.120000+01:00')).toBe(true)
  })

  test('rejects invalid calendar dates, out-of-range times/offsets, missing timezone offsets, and non-strings', () => {
    expect(isDate('2020-02-29')).toBe(true)
    expect(isDate('2021-02-29')).toBe(false)
    expect(isDate('2020-02-30')).toBe(false)
    expect(isDate('2020-13-01')).toBe(false)

    const invalidInputs: unknown[] = [
      '2020-02-30T00:00:00Z',
      '2021-02-29T00:00:00Z',
      '2020-13-01T00:00:00Z',
      '2020-01-10T24:00:00Z',
      '2020-01-10T00:60:00Z',
      '2020-01-10T00:00:60Z',
      '2020-01-10T00:00:00+24:00',
      '2020-01-10T00:00:00+00:60',
      '2020-01-10T00:00:00',
      '2020-01-10 00:00:00Z',
      '2020-01-10',
      '2020',
      'Jan 10, 2020',
      '2020-01-10T00:00:00.1234567Z',
      '',
      null,
      undefined,
      1578614400000,
    ]
    for (const bad of invalidInputs) {
      expect(instantMicros(bad)).toBeUndefined()
      expect(sameInstant(bad, '2020-01-10T00:00:00Z')).toBe(false)
      expect(sameInstant(bad, bad)).toBe(false)
    }
  })

  test('validators reject invalid timestamps and missing timezone offsets', async () => {
    for (const badStamp of ['2020', 'Jan 10, 2020', '2020-02-30T00:00:00Z', '2020-01-10T00:00:00']) {
      const s = clone(await mock('retained').getSummary()) as QualitySummary
      s.publication.dataset!.published_at = badStamp
      expect(errMsg(() => parseQualitySummary(s))).toMatch(/timestamp/)
    }
  })

  test('snapshotIdentityOf only carries fields returned by each endpoint and compares timestamps by instant', async () => {
    const client = api('retained')
    const [summary, list, detail, evidence] = await Promise.all([
      client.getSummary(),
      client.listChecks({}, 1, 10),
      client.getCheck('dq.dbt.daily'),
      client.getEvidence(),
    ])
    const sId = snapshotIdentityOf(summary)
    const lId = snapshotIdentityOf(list)
    const dId = snapshotIdentityOf(detail)
    const eId = snapshotIdentityOf(evidence)

    expect('published_at' in lId).toBe(false)
    expect('invocation_id' in lId).toBe(false)
    expect('rejection_code' in lId).toBe(false)
    expect('published_at' in dId).toBe(false)
    expect('inventory_origin' in eId).toBe(false)
    expect(eId.inventory_digest).toBe(summary.inventory_digest)

    const notRetainedEvId = snapshotIdentityOf(await api('not_retained').getEvidence())
    expect('inventory_digest' in notRetainedEvId).toBe(false)
    expect('inventory_origin' in notRetainedEvId).toBe(false)

    // Equivalent timezone offset and fractional precision on published_at match across Summary and Evidence.
    const offsetEvidence = clone(evidence)
    offsetEvidence.publication.dataset!.published_at = '2020-01-10T01:00:00.000000+01:00'
    expect(sameQualitySnapshot(sId, snapshotIdentityOf(offsetEvidence))).toBe(true)

    // A 1-microsecond difference is detected as a different snapshot.
    const plusOneMicro = clone(evidence)
    plusOneMicro.publication.dataset!.published_at = '2020-01-10T00:00:00.000001Z'
    expect(sameQualitySnapshot(sId, snapshotIdentityOf(plusOneMicro))).toBe(false)
  })

  test('never treats missing observation or missing required identity fields as proof that two snapshots agree', async () => {
    const unobsClient = api('unobserved')
    const [uSummary, uList, uDetail, uEvidence] = await Promise.all([
      unobsClient.getSummary(),
      unobsClient.listChecks({}, 1, 10),
      unobsClient.getCheck('dq.dbt.daily'),
      unobsClient.getEvidence(),
    ])
    const ids = [uSummary, uList, uDetail, uEvidence].map(snapshotIdentityOf)
    for (const a of ids) {
      for (const b of ids) {
        expect(sameQualitySnapshot(a, b)).toBe(false)
      }
    }

    const retainedId = snapshotIdentityOf(await api('retained').getSummary())
    expect(sameQualitySnapshot({ ...retainedId, evidence_digest: null }, { ...retainedId, evidence_digest: null })).toBe(false)
    expect(sameQualitySnapshot({ ...retainedId, invocation_id: null }, { ...retainedId, invocation_id: null })).toBe(false)
    expect(sameQualitySnapshot({ ...retainedId, published_at: null }, { ...retainedId, published_at: null })).toBe(false)

    const invSummary = snapshotIdentityOf(await api('invalid').getSummary())
    const invOtherCode = { ...invSummary, rejection_code: 'digest' }
    expect(sameQualitySnapshot(invSummary, invOtherCode)).toBe(false)
  })
})

describe('genuinely possible 3d887cb backend responses across all seven availability states', () => {
  const states: readonly {
    availability: QualityAvailability
    observed: boolean
    origin: 'publication' | 'current_build'
    rejection: string | null
    retained: boolean
  }[] = [
    { availability: 'retained', observed: true, origin: 'publication', rejection: null, retained: true },
    { availability: 'not_retained', observed: true, origin: 'current_build', rejection: null, retained: false },
    { availability: 'not_installed', observed: true, origin: 'current_build', rejection: null, retained: false },
    { availability: 'unobserved', observed: false, origin: 'current_build', rejection: null, retained: false },
    { availability: 'unavailable', observed: true, origin: 'current_build', rejection: 'read_failed', retained: false },
    { availability: 'invalid', observed: true, origin: 'current_build', rejection: 'stale_or_foreign', retained: false },
    { availability: 'incompatible', observed: true, origin: 'current_build', rejection: 'schema_version', retained: false },
  ]

  test('covers all seven contract availability states', () => {
    expect(states.map((s) => s.availability)).toEqual([...QUALITY_AVAILABILITIES])
  })

  for (const spec of states) {
    test(`state "${spec.availability}": summary, list, detail, and evidence pass strict validation`, async () => {
      const client = api(spec.availability)
      const [summary, list, dbtDetail, runtimeDetail, evidence] = await Promise.all([
        client.getSummary(),
        client.listChecks({}, 1, 100),
        client.getCheck('dq.dbt.daily'),
        client.getCheck('dq.runtime.coverage_range'),
        client.getEvidence(),
      ])

      expect(summary.schema_version).toBe(QUALITY_SCHEMA_VERSION)
      expect(summary.inventory_origin).toBe(spec.origin)
      expect(summary.publication.state).toBe(spec.observed ? 'observed' : 'not_observed')
      expect(summary.publication.dataset !== null).toBe(spec.observed)
      expect(summary.publication.evidence.availability).toBe(spec.availability)
      expect(summary.publication.evidence.rejection_code).toBe(spec.rejection)
      expect(hasRetainedEvidence(summary.publication)).toBe(spec.retained)

      expect(list.evidence_availability).toBe(spec.availability)
      expect(list.total_items).toBe(summary.declared)
      expect(list.items).toHaveLength(summary.declared)

      if (spec.retained) {
        expect(hasCompleteRetainedEvidence(summary.publication)).toBe(true)
        expect(isPublicationEligibleEvidence(evidence)).toBe(true)
        expect(allDeclaredChecksPassed(summary)).toBe(true)
        expect(dbtDetail.result.status).toBe('passed')
        expect(dbtDetail.result.evidence_ref).toBe('test.datapilot.daily')
        expect(runtimeDetail.result.status).toBe('passed')
        expect(evidence.identity).not.toBeNull()
        expect(evidence.models).toHaveLength(inventory.models.length)
        expect(evidence.reconciliation).toHaveLength(QUALITY_SOURCE_FILES.length)
        expect(evidence.reconciliation_totals).toEqual({
          files: 9,
          reconciled_files: 9,
          ledger_rows: 81,
          bronze_rows: 81,
          retained_rows: 81,
        })
      } else {
        expect(hasCompleteRetainedEvidence(summary.publication)).toBe(false)
        expect(isPublicationEligibleEvidence(evidence)).toBe(false)
        expect(allDeclaredChecksPassed(summary)).toBe(false)
        expect(dbtDetail.result.status).toBe('unavailable')
        expect(dbtDetail.result.reason).toBe(spec.availability)
        expect(dbtDetail.result.evidence_ref).toBeNull()
        expect(runtimeDetail.result.status).toBe(spec.observed ? 'passed' : 'unavailable')
        expect(evidence.identity).toBeNull()
        expect(evidence.models).toEqual([])
        expect(evidence.reconciliation).toEqual([])
        expect(evidence.reconciliation_totals).toBeNull()
      }

      const [summaryId, listId, dbtDetailId, runtimeDetailId, evidenceId] = [
        summary,
        list,
        dbtDetail,
        runtimeDetail,
        evidence,
      ].map(snapshotIdentityOf)
      // `sameQualitySnapshot` is backed by `compareQualitySnapshots` and never contradicts it:
      // - Summary vs Evidence carry `published_at` on both sides, so all observed states agree.
      // - Summary vs CheckList/CheckDetail lack `published_at` on the list/detail side, so only retained
      //   states (which carry `evidence_digest` on both sides) prove publication-instance equality.
      expect(sameQualitySnapshot(summaryId, evidenceId)).toBe(spec.observed)
      expect(compareQualitySnapshots(summaryId, evidenceId).status).toBe(spec.observed ? 'agreement' : 'unknown')
      for (const id of [listId, dbtDetailId, runtimeDetailId]) {
        expect(sameQualitySnapshot(summaryId, id)).toBe(spec.retained)
        expect(compareQualitySnapshots(summaryId, id).status).toBe(spec.retained ? 'agreement' : 'unknown')
      }
    })
  }

  test('accepts invalid-identity degraded responses with empty dataset_version/source and never treats them as snapshot agreement', async () => {
    const base = createMockQualityApi('invalid_identity', { latency: 0 })
    const summary = clone((await base.getSummary()) as QualitySummary)
    summary.publication.dataset!.dataset_version = ''
    summary.publication.dataset!.source = ''
    const list = clone((await base.listChecks({}, 1, 10)) as QualityCheckList)
    list.dataset_version = ''
    const detail = clone((await base.getCheck('dq.dbt.daily')) as QualityCheckDetail)
    detail.dataset_version = ''
    const evidence = clone((await base.getEvidence()) as QualityEvidence)
    evidence.publication.dataset!.dataset_version = ''
    evidence.publication.dataset!.source = ''

    const parsedSummary = parseQualitySummary(summary)
    const parsedList = parseQualityCheckList(list, { filter: {}, page: 1, pageSize: 10 })
    const parsedDetail = parseQualityCheckDetail(detail, 'dq.dbt.daily')
    const parsedEvidence = parseQualityEvidence(evidence)

    expect(parsedSummary.publication.dataset?.dataset_version).toBe('')
    expect(parsedList.dataset_version).toBe('')
    expect(parsedDetail.dataset_version).toBe('')
    expect(parsedEvidence.publication.dataset?.source).toBe('')

    // Empty dataset_version never proves agreement, even when published_at matches.
    expect(compareQualitySnapshots(snapshotIdentityOf(parsedSummary), snapshotIdentityOf(parsedEvidence)).status).toBe('unknown')
    expect(sameQualitySnapshot(snapshotIdentityOf(parsedSummary), snapshotIdentityOf(parsedEvidence))).toBe(false)

    // Inventory drift is still detected despite empty dataset_version.
    const driftedList = clone(parsedList)
    driftedList.inventory_digest = 'e'.repeat(64)
    expect(compareQualitySnapshots(snapshotIdentityOf(parsedSummary), snapshotIdentityOf(driftedList))).toMatchObject({
      status: 'disagreement',
      kind: 'inventory_drift',
      fields: ['inventory_digest'],
    })
  })

  test('retained + complete + eligible publication can still have a failed runtime observation check', async () => {
    const client = api('retained_runtime_failed')
    const [summary, failedDetail, evidence] = await Promise.all([
      client.getSummary(),
      client.getCheck('dq.runtime.columns_v_dataset'),
      client.getEvidence(),
    ])
    expect(hasRetainedEvidence(summary.publication)).toBe(true)
    expect(hasCompleteRetainedEvidence(summary.publication)).toBe(true)
    expect(isPublicationEligibleEvidence(evidence)).toBe(true)
    expect(allDeclaredChecksPassed(summary)).toBe(false)
    expect(summary.by_status.failed).toBe(1)
    expect(summary.failure_rows.sum_of_reported_rows).toBe(0)
    expect(failedDetail.result.status).toBe('failed')
    expect(failedDetail.result.failure_rows).toBeNull()
  })

  test('retained or degraded publication can have unavailable runtime view checks when catalog is absent at request time', async () => {
    const retainedNoCatalog = clone(await mock('retained').getSummary()) as QualitySummary
    retainedNoCatalog.by_status.passed -= 3
    retainedNoCatalog.by_status.unavailable += 3
    retainedNoCatalog.by_dimension.schema_conformity!.passed = 0
    retainedNoCatalog.by_dimension.schema_conformity!.unavailable = 3
    retainedNoCatalog.coverage.executed -= 3
    const parsedRetained = parseQualitySummary(retainedNoCatalog)
    expect(hasCompleteRetainedEvidence(parsedRetained.publication)).toBe(true)
    expect(allDeclaredChecksPassed(parsedRetained)).toBe(false)
    expect(parsedRetained.by_status.unavailable).toBe(3)

    const degradedNoCatalog = clone(await mock('not_retained').getSummary()) as QualitySummary
    degradedNoCatalog.by_status.passed = 1
    degradedNoCatalog.by_status.unavailable = degradedNoCatalog.declared - 1
    degradedNoCatalog.by_dimension.schema_conformity!.passed = 0
    degradedNoCatalog.by_dimension.schema_conformity!.unavailable = degradedNoCatalog.by_dimension.schema_conformity!.declared
    degradedNoCatalog.coverage.executed = 1
    expect(parseQualitySummary(degradedNoCatalog).by_status.passed).toBe(1)
  })

  test('invalid observed dataset identity with malformed version, unknown source, and reversed coverage passes all endpoints', async () => {
    const client = api('invalid_identity')
    const [summary, list, coverageDetail, evidence] = await Promise.all([
      client.getSummary(),
      client.listChecks({ status: 'failed' }, 1, 50),
      client.getCheck('dq.runtime.coverage_range'),
      client.getEvidence(),
    ])
    expect(summary.publication.state).toBe('observed')
    expect(summary.publication.dataset).toMatchObject({
      dataset_version: 'weird',
      source: 'weird',
      coverage_start: '2020-01-10',
      coverage_end: '2020-01-01',
    })
    expect(summary.publication.evidence).toMatchObject({
      availability: 'invalid',
      rejection_code: 'identity_malformed',
    })
    expect(summary.by_status.failed).toBe(1)
    expect(list.items.map((i) => i.id)).toEqual(['dq.runtime.coverage_range'])
    expect(coverageDetail.result.status).toBe('failed')
    expect(evidence.identity).toBeNull()
  })

  test('no hardcoded inventory counts: validates a minimal 3-check, 1-model, 2-dimension inventory', async () => {
    const mini: QualityInventory = {
      schema_version: QUALITY_SCHEMA_VERSION,
      inventory_digest: '1'.repeat(64),
      checks: [
        inventory.checks.find((c) => c.id === 'dq.dbt.daily')!,
        inventory.checks.find((c) => c.id === 'dq.gate.kpi_chronology')!,
        inventory.checks.find((c) => c.id === 'dq.runtime.coverage_range')!,
      ].sort((a, b) => (a.id < b.id ? -1 : 1)),
      models: [inventory.models[0]],
    }
    const retainedClient = api('retained', mini)
    const s = await retainedClient.getSummary()
    expect(s.declared).toBe(3)
    expect(Object.keys(s.by_dimension)).toHaveLength(2)
    expect(s.by_status.passed).toBe(3)
    expect(s.failure_rows.reported_for_checks).toBe(1)
    expect((await retainedClient.listChecks({}, 1, 50)).total_items).toBe(3)
    expect((await retainedClient.getEvidence()).models).toHaveLength(1)

    const notRetainedSummary = await api('not_retained', mini).getSummary()
    expect(notRetainedSummary.declared).toBe(3)
    expect(notRetainedSummary.by_status.passed).toBe(1)
    expect(notRetainedSummary.by_status.unavailable).toBe(2)
  })
})

describe('contract-valid responses not emitted under 3d887cb eligible_only=True retention', () => {
  // In accepted backend `3d887cb`, `load_record(eligible_only=True)` rejects stored records with failed dbt checks,
  // partial completeness, non-success models, or unreconciled source files to `availability: 'invalid'` (`not_eligible`).
  // The OpenAPI schema and `backend/quality.py` domain models still permit these shapes (e.g. for future diagnostic retention),
  // so contract parsers accept them while semantic helpers accurately distinguish them from eligible passing runs.

  test('contract-valid complete retained summary and detail with a failed dbt check and positive failure_rows', async () => {
    const s = clone(await mock('retained').getSummary()) as QualitySummary
    s.by_status.passed -= 1
    s.by_status.failed += 1
    s.by_dimension.aggregation_reconciliation!.passed -= 1
    s.by_dimension.aggregation_reconciliation!.failed += 1
    s.failure_rows.sum_of_reported_rows = 7
    const parsedSummary = parseQualitySummary(s)
    expect(hasRetainedEvidence(parsedSummary.publication)).toBe(true)
    expect(hasCompleteRetainedEvidence(parsedSummary.publication)).toBe(true)
    expect(allDeclaredChecksPassed(parsedSummary)).toBe(false)
    expect(parsedSummary.failure_rows.sum_of_reported_rows).toBe(7)

    const detail = clone(await mock('retained').getCheck('dq.dbt.daily')) as QualityCheckDetail
    detail.result.status = 'failed'
    detail.result.observed = '7 failing rows'
    detail.result.failure_rows = 7
    const parsedDetail = parseQualityCheckDetail(detail, 'dq.dbt.daily')
    expect(parsedDetail.result.status).toBe('failed')
    expect(parsedDetail.result.failure_rows).toBe(7)
  })

  test('contract-valid retained partial evidence with a non-success model is not complete and not publication-eligible', async () => {
    const ev = clone(await mock('retained').getEvidence()) as QualityEvidence
    ev.publication.evidence.completeness = 'partial'
    ev.models[0].status = 'not_executed'
    ev.models[0].completed_at = null
    ev.models[0].evidence_ref = null

    const parsed = parseQualityEvidence(ev)
    expect(hasRetainedEvidence(parsed.publication)).toBe(true)
    expect(hasCompleteRetainedEvidence(parsed.publication)).toBe(false)
    expect(isPublicationEligibleEvidence(parsed)).toBe(false)
  })

  test('contract-valid retained evidence with an unreconciled row is not publication-eligible', async () => {
    const ev = clone(await mock('retained').getEvidence()) as QualityEvidence
    ev.reconciliation[0].retained_rows = ev.reconciliation[0].bronze_rows - 1
    ev.reconciliation[0].reconciled = false
    ev.reconciliation_totals!.reconciled_files -= 1
    ev.reconciliation_totals!.retained_rows -= 1

    const parsed = parseQualityEvidence(ev)
    expect(parsed.reconciliation_totals?.reconciled_files).toBe(8)
    expect(isPublicationEligibleEvidence(parsed)).toBe(false)
  })
})

describe('synthetic fault-injection cases rejected as BAD_RESPONSE', () => {
  test('rejects unknown/missing fields and unsupported schema_version', async () => {
    const s = clone(await mock('retained').getSummary()) as Record<string, unknown>
    expect(errMsg(() => parseQualitySummary({ ...s, extra: true }))).toMatch(/unexpected field extra/)
    const { declared: _d, ...missing } = s
    void _d
    expect(errMsg(() => parseQualitySummary(missing))).toMatch(/missing field declared/)
    expect(errMsg(() => parseQualitySummary({ ...s, schema_version: 'dp06b-9' }))).toMatch(/unsupported schema version/)
  })

  test('rejects contradictory publication, availability, origin, completeness, and rejection_code combinations', async () => {
    const base = await mock('retained').getSummary()

    const noDataset = clone(base) as QualitySummary
    noDataset.publication.dataset = null
    expect(errMsg(() => parseQualitySummary(noDataset))).toMatch(/state and dataset disagree/)

    const wrongOrigin = clone(base) as QualitySummary
    wrongOrigin.inventory_origin = 'current_build'
    expect(errMsg(() => parseQualitySummary(wrongOrigin))).toMatch(/inventory_origin disagrees/)

    const retainedWithRejection = clone(base) as QualitySummary
    retainedWithRejection.publication.evidence.rejection_code = 'stale_or_foreign'
    expect(errMsg(() => parseQualitySummary(retainedWithRejection))).toMatch(/cannot carry a rejection_code/)

    const retainedMissingDigest = clone(base) as QualitySummary
    retainedMissingDigest.publication.evidence.evidence_digest = null
    expect(errMsg(() => parseQualitySummary(retainedMissingDigest))).toMatch(/must carry completeness, evidence_digest/)

    const completeWithSkipped = clone(base) as QualitySummary
    completeWithSkipped.by_status.passed -= 1
    completeWithSkipped.by_status.skipped += 1
    completeWithSkipped.by_dimension.aggregation_reconciliation!.passed -= 1
    completeWithSkipped.by_dimension.aggregation_reconciliation!.skipped += 1
    completeWithSkipped.coverage.executed -= 1
    expect(errMsg(() => parseQualitySummary(completeWithSkipped))).toMatch(/complete evidence cannot report errored, skipped or not_executed/)

    const notRetainedWithDigest = clone(await mock('not_retained').getSummary()) as QualitySummary
    notRetainedWithDigest.publication.evidence.evidence_digest = 'a'.repeat(64)
    expect(errMsg(() => parseQualitySummary(notRetainedWithDigest))).toMatch(/cannot carry retained evidence fields/)

    const invalidNoCode = clone(await mock('invalid').getSummary()) as QualitySummary
    invalidNoCode.publication.evidence.rejection_code = null
    expect(errMsg(() => parseQualitySummary(invalidNoCode))).toMatch(/requires a rejection_code/)

    const notInstalledWithCode = clone(await mock('not_installed').getSummary()) as QualitySummary
    notInstalledWithCode.publication.evidence.rejection_code = 'unexpected'
    expect(errMsg(() => parseQualitySummary(notInstalledWithCode))).toMatch(/cannot carry a rejection_code/)

    const unobservedExecuted = clone(await mock('unobserved').getSummary()) as QualitySummary
    unobservedExecuted.by_status.unavailable -= 1
    unobservedExecuted.by_status.passed += 1
    unobservedExecuted.by_dimension.temporal_coverage!.unavailable -= 1
    unobservedExecuted.by_dimension.temporal_coverage!.passed += 1
    unobservedExecuted.coverage.executed = 1
    expect(errMsg(() => parseQualitySummary(unobservedExecuted))).toMatch(/unobserved publication cannot report executed/)
  })

  test('rejects broken summary arithmetic and impossible failure_rows bounds', async () => {
    const base = await mock('retained').getSummary()

    const badSum = clone(base) as QualitySummary
    badSum.by_status.passed -= 1
    expect(errMsg(() => parseQualitySummary(badSum))).toMatch(/do not sum to declared/)

    const badCov = clone(base) as QualitySummary
    badCov.coverage.executed -= 1
    expect(errMsg(() => parseQualitySummary(badCov))).toMatch(/coverage counts disagree/)

    const ghostFailures = clone(base) as QualitySummary
    ghostFailures.failure_rows.sum_of_reported_rows = 1
    expect(errMsg(() => parseQualitySummary(ghostFailures))).toMatch(/when no checks failed/)

    // When reported_for_checks > passed, at least (reported_for_checks - passed) failed checks reported failure_rows >= 1.
    const impossibleZeroSum = clone(base) as QualitySummary
    impossibleZeroSum.by_status.passed = 40
    impossibleZeroSum.by_status.failed = 19
    impossibleZeroSum.by_dimension.completeness!.passed = 6
    impossibleZeroSum.by_dimension.completeness!.failed = 19
    impossibleZeroSum.failure_rows.reported_for_checks = 48
    impossibleZeroSum.failure_rows.sum_of_reported_rows = 7
    expect(errMsg(() => parseQualitySummary(impossibleZeroSum))).toMatch(/smaller than the minimum failing checks/)

    const nonRetainedReported = clone(await mock('not_retained').getSummary()) as QualitySummary
    nonRetainedReported.failure_rows.reported_for_checks = 1
    expect(errMsg(() => parseQualitySummary(nonRetainedReported))).toMatch(/cannot report failure_rows/)
  })

  test('rejects check list request mismatch, pagination mismatch, filter mismatch, and invalid item outcomes', async () => {
    const list = (await mock('retained').listChecks({ dimension: 'uniqueness' }, 1, 3)) as QualityCheckList
    expect(errMsg(() => parseQualityCheckList(list, { filter: { dimension: 'uniqueness' }, page: 2, pageSize: 3 }))).toMatch(
      /different page/,
    )
    expect(errMsg(() => parseQualityCheckList(list, { filter: { dimension: 'validity' }, page: 1, pageSize: 3 }))).toMatch(
      /requested filter/,
    )

    const shortSlice = clone(list)
    shortSlice.items.pop()
    expect(errMsg(() => parseQualityCheckList(shortSlice, { filter: { dimension: 'uniqueness' }, page: 1, pageSize: 3 }))).toMatch(
      /pagination bounds/,
    )

    const passedWithRows = clone(list)
    passedWithRows.items[0].failure_rows = 2
    expect(errMsg(() => parseQualityCheckList(passedWithRows, { filter: { dimension: 'uniqueness' }, page: 1, pageSize: 3 }))).toMatch(
      /passed check cannot report failing rows/,
    )

    const notRetainedPassedDbt = clone(
      (await mock('not_retained').listChecks({ dimension: 'uniqueness' }, 1, 3)) as QualityCheckList,
    )
    notRetainedPassedDbt.items[0].status = 'passed'
    expect(
      errMsg(() => parseQualityCheckList(notRetainedPassedDbt, { filter: { dimension: 'uniqueness' }, page: 1, pageSize: 3 })),
    ).toMatch(/cannot report non-runtime check status/)
  })

  test('rejects check detail mismatches and invalid evidence_ref bindings', async () => {
    const detail = (await mock('retained').getCheck('dq.dbt.daily')) as QualityCheckDetail
    expect(errMsg(() => parseQualityCheckDetail(detail, 'dq.dbt.amounts'))).toMatch(/different check/)

    const badRef = clone(detail)
    badRef.result.evidence_ref = 'test.datapilot.wrong'
    expect(errMsg(() => parseQualityCheckDetail(badRef, 'dq.dbt.daily'))).toMatch(/evidence_ref disagrees/)

    const failedZero = clone(detail)
    failedZero.result.status = 'failed'
    failedZero.result.failure_rows = 0
    expect(errMsg(() => parseQualityCheckDetail(failedZero, 'dq.dbt.daily'))).toMatch(/failed check cannot report zero/)

    const gate = (await mock('retained').getCheck('dq.gate.metadata_valid')) as QualityCheckDetail
    expect(parseQualityCheckDetail(gate, 'dq.gate.metadata_valid').result.evidence_ref).toBe('publisher_transaction')
    const badGateRef = clone(gate)
    badGateRef.result.evidence_ref = 'wrong_ref'
    expect(errMsg(() => parseQualityCheckDetail(badGateRef, 'dq.gate.metadata_valid'))).toMatch(/evidence_ref disagrees/)
  })

  test('rejects inconsistent evidence identity, complete-with-failed-model, reconciliation contradictions, and non-retained payload leaks', async () => {
    const retainedEv = (await mock('retained').getEvidence()) as QualityEvidence

    const completeFailedModel = clone(retainedEv)
    completeFailedModel.models[0].status = 'error'
    expect(errMsg(() => parseQualityEvidence(completeFailedModel))).toMatch(/complete evidence requires every model/)

    const mismatchVersion = clone(retainedEv)
    mismatchVersion.identity!.archive_sha256 = 'c'.repeat(64)
    expect(errMsg(() => parseQualityEvidence(mismatchVersion))).toMatch(/dataset_version disagrees/)

    const badReconciled = clone(retainedEv)
    badReconciled.reconciliation[0].retained_rows = 999
    badReconciled.reconciliation_totals!.retained_rows += 994
    expect(errMsg(() => parseQualityEvidence(badReconciled))).toMatch(/reconciled row cannot have unequal/)

    const badTotals = clone(retainedEv)
    badTotals.reconciliation_totals!.ledger_rows += 1
    expect(errMsg(() => parseQualityEvidence(badTotals))).toMatch(/reconciliation_totals disagree/)

    const leakedNonRetained = clone((await mock('not_retained').getEvidence()) as QualityEvidence)
    leakedNonRetained.models = retainedEv.models
    expect(errMsg(() => parseQualityEvidence(leakedNonRetained))).toMatch(/empty models and reconciliation/)
  })
})

describe('mock Quality transport filters, pagination, errors, and abort handling', () => {
  test('filters checks by dimension, status, kind, and object_id and paginates deterministically', async () => {
    const client = api('retained')
    const page1 = await client.listChecks({ dimension: 'uniqueness' }, 1, 3)
    const page2 = await client.listChecks({ dimension: 'uniqueness' }, 2, 3)
    expect(page1.total_items).toBe(9)
    expect(page1.items).toHaveLength(3)
    expect(page2.items).toHaveLength(3)
    expect(page1.items[0].id < page2.items[0].id).toBe(true)

    const emptyPage = await client.listChecks({ dimension: 'uniqueness' }, 4, 3)
    expect(emptyPage.total_items).toBe(9)
    expect(emptyPage.items).toEqual([])

    const byObject = await client.listChecks({ object_id: 'gold.fct_orders', kind: 'dbt_singular' }, 1, 50)
    expect(byObject.items.length).toBeGreaterThan(0)
    expect(byObject.items.every((c) => c.objects.includes('gold.fct_orders') && c.kind === 'dbt_singular')).toBe(true)
  })

  test('returns 404, 422, 500, 503 ApiErrors and respects AbortSignal', async () => {
    await expect(api('retained').getCheck('dq.dbt.nope')).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
    await expect(api('retained').getCheck('BAD')).rejects.toMatchObject({ status: 422, code: 'VALIDATION_ERROR' })
    await expect(api('retained').listChecks({}, 0, 50)).rejects.toMatchObject({ status: 422, code: 'VALIDATION_ERROR' })
    await expect(api('retained').listChecks({}, 1, 101)).rejects.toMatchObject({ status: 422, code: 'VALIDATION_ERROR' })
    await expect(api('retained').listChecks({ object_id: 'bad' }, 1, 50)).rejects.toMatchObject({
      status: 422,
      code: 'VALIDATION_ERROR',
    })
    await expect(api('error').getSummary()).rejects.toMatchObject({ status: 500, code: 'INTERNAL_ERROR' })
    await expect(api('service_unavailable').getSummary()).rejects.toMatchObject({
      status: 503,
      code: 'DATA_UNAVAILABLE',
      unavailable: true,
    })

    const ac = new AbortController()
    ac.abort()
    await expect(createMockQualityApi('slow').getSummary(ac.signal)).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('HTTP Quality transport and real/mock mode isolation', () => {
  const jsonRes = (status: number, body: unknown, requestId?: string) =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: requestId ? { 'X-Request-ID': requestId } : undefined,
      }),
    )

  test('builds all four contract GET URLs and omits absent filter parameters', async () => {
    const fetchMock = vi.fn(() => jsonRes(200, {}))
    const client = createHttpQualityApi('http://localhost:8000/', fetchMock as unknown as typeof fetch)

    await client.getSummary()
    await client.listChecks({}, 1, 50)
    await client.listChecks(
      { dimension: 'uniqueness', status: 'passed', kind: 'dbt_generic', object_id: 'gold.fct_orders' },
      2,
      25,
    )
    await client.getCheck('dq.dbt.daily')
    await client.getEvidence()

    expect((fetchMock.mock.calls as unknown as string[][]).map((c) => c[0])).toEqual([
      'http://localhost:8000/api/v1/quality',
      'http://localhost:8000/api/v1/quality/checks?page=1&page_size=50',
      'http://localhost:8000/api/v1/quality/checks?dimension=uniqueness&status=passed&kind=dbt_generic&object_id=gold.fct_orders&page=2&page_size=25',
      'http://localhost:8000/api/v1/quality/checks/dq.dbt.daily',
      'http://localhost:8000/api/v1/quality/evidence',
    ])
  })

  test('preserves NOT_FOUND, METHOD_NOT_ALLOWED (only with 405), VALIDATION_ERROR, DATA_UNAVAILABLE, and NETWORK_ERROR', async () => {
    const errBody = (code: string, message: string, request_id: string) => ({ error: { code, message, request_id } })

    const c404 = createHttpQualityApi(
      'http://x',
      (() => jsonRes(404, errBody('NOT_FOUND', 'No such quality check.', 'rq-404'))) as unknown as typeof fetch,
    )
    await expect(c404.getCheck('dq.dbt.nope')).rejects.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
      requestId: 'rq-404',
      unavailable: false,
    })

    const c405 = createHttpQualityApi(
      'http://x',
      (() => jsonRes(405, errBody('METHOD_NOT_ALLOWED', 'Only GET is supported.', 'rq-405'))) as unknown as typeof fetch,
    )
    await expect(c405.getSummary()).rejects.toMatchObject({
      status: 405,
      code: 'METHOD_NOT_ALLOWED',
      requestId: 'rq-405',
      unavailable: false,
    })

    const c500Mna = createHttpQualityApi(
      'http://x',
      (() => jsonRes(500, errBody('METHOD_NOT_ALLOWED', 'Bad code on 500.', 'rq-500'))) as unknown as typeof fetch,
    )
    await expect(c500Mna.getSummary()).rejects.toMatchObject({ status: 500, code: 'INTERNAL_ERROR' })

    const c422 = createHttpQualityApi(
      'http://x',
      (() => jsonRes(422, errBody('VALIDATION_ERROR', 'Invalid filter.', 'rq-422'))) as unknown as typeof fetch,
    )
    await expect(c422.listChecks({}, 1, 50)).rejects.toMatchObject({
      status: 422,
      code: 'VALIDATION_ERROR',
      requestId: 'rq-422',
    })

    const c503 = createHttpQualityApi(
      'http://x',
      (() => jsonRes(503, errBody('DATA_UNAVAILABLE', 'Database unreachable.', 'rq-503'))) as unknown as typeof fetch,
    )
    await expect(c503.getEvidence()).rejects.toMatchObject({
      status: 503,
      code: 'DATA_UNAVAILABLE',
      requestId: 'rq-503',
      unavailable: true,
    })

    const cNet = createHttpQualityApi(
      'http://x',
      (() => Promise.reject(new TypeError('Failed to fetch'))) as unknown as typeof fetch,
    )
    await expect(cNet.getSummary()).rejects.toMatchObject({ status: 0, code: 'NETWORK_ERROR' })
  })

  test('real mode ignores fixture scenario params and never falls back to fixtures on HTTP errors', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { code: 'DATA_UNAVAILABLE', message: 'Warehouse offline.', request_id: 'rq-real-503' } }),
          { status: 503 },
        ),
      )

    try {
      const setup = createApi(
        { VITE_API_MODE: 'real', VITE_API_BASE_URL: 'http://real-api.test' },
        '?scenario=not_retained',
      )
      expect(setup.mode).toBe('real')
      await expect(setup.quality.getSummary()).rejects.toMatchObject({
        status: 503,
        code: 'DATA_UNAVAILABLE',
        requestId: 'rq-real-503',
        unavailable: true,
      })
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expect(fetchSpy.mock.calls[0]?.[0]).toBe('http://real-api.test/api/v1/quality')
    } finally {
      fetchSpy.mockRestore()
    }
  })

  test('mock mode honors valid Quality scenario params and defaults gracefully for unrelated scenarios', async () => {
    const notRetained = createApi({}, '?scenario=not_retained')
    expect(notRetained.mode).toBe('mock')
    expect((await notRetained.quality.getSummary()).publication.evidence.availability).toBe('not_retained')

    await expect(createApi({}, '?scenario=service_unavailable').quality.getSummary()).rejects.toMatchObject({
      status: 503,
      code: 'DATA_UNAVAILABLE',
    })
    await expect(createApi({}, '?scenario=error').quality.getSummary()).rejects.toMatchObject({
      status: 500,
      code: 'INTERNAL_ERROR',
    })

    // Overview/Catalog-specific scenarios do not crash Quality in mock mode.
    expect((await createApi({}, '?scenario=empty').quality.getSummary()).publication.evidence.availability).toBe('retained')
  })
})
