import { act, renderHook, waitFor } from '@testing-library/react'
import { ApiError } from '../api/errors'
import {
  QUALITY_AVAILABILITIES,
  QUALITY_DIMENSIONS,
  QUALITY_KINDS,
  QUALITY_MODEL_STATUSES,
  QUALITY_STATUSES,
  type QualityCheckDetail,
  type QualityCheckList,
  type QualityEvidence,
  type QualitySummary,
  type QualityTransport,
} from '../api/quality-types'
import { snapshotIdentityOf, validatedQuality } from '../api/quality-validate'
import { qualityEvidence } from '../lib/qualityEvidence'
import {
  AVAILABILITY_LABELS,
  DIMENSION_LABELS,
  KIND_LABELS,
  MODEL_STATUS_LABELS,
  STATUS_LABELS,
  describeQualityPosture,
  formatCompletedAt,
  formatDatasetSource,
  formatFailureRows,
  formatFailureRowsSummary,
} from '../lib/qualityLabels'
import { createMockQualityApi, type QualityScenario } from '../mock/quality'
import {
  DEFAULT_QUALITY_SCOPE,
  compareQualitySnapshots,
  evaluateQualitySnapshots,
  normalizeQualityScope,
  parseQualityScope,
  qualityChecksPath,
  qualityHash,
  useQuality,
} from './useQuality'

const deferred = <T,>() => {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const clone = <T,>(v: T): T => structuredClone(v)
const mockTransport = (scenario: QualityScenario = 'retained'): QualityTransport =>
  createMockQualityApi(scenario, { latency: 0 })
const mockApi = (scenario: QualityScenario = 'retained') => validatedQuality(mockTransport(scenario))

beforeEach(() => {
  window.history.replaceState(null, '', '#quality')
})

afterEach(() => {
  window.history.replaceState(null, '', '#')
})

describe('URL scope parsing, serialization, normalization, and Catalog deep links', () => {
  test('round-trips tab, filters, pagination, and selected check while omitting defaults', () => {
    expect(qualityHash(DEFAULT_QUALITY_SCOPE)).toBe('#quality')
    expect(parseQualityScope('#quality')).toEqual(DEFAULT_QUALITY_SCOPE)

    const full = {
      tab: 'evidence' as const,
      dimension: 'uniqueness' as const,
      status: 'failed' as const,
      kind: 'dbt_singular' as const,
      object_id: 'gold.fct_orders',
      page: 2,
      pageSize: 25,
      check: 'dq.dbt.daily',
    }
    const serialized = qualityHash(full)
    expect(serialized).toBe(
      '#quality?tab=evidence&dimension=uniqueness&status=failed&kind=dbt_singular&object_id=gold.fct_orders&page=2&page_size=25&check=dq.dbt.daily',
    )
    expect(parseQualityScope(serialized)).toEqual(full)
  })

  test('rejects unknown, repeated, out-of-range, or malformed params one key at a time', () => {
    expect(
      parseQualityScope(
        '#quality?tab=other&dimension=bad&status=ok&kind=sql&object_id=Gold.Orders&page=0&page_size=101&check=BAD',
      ),
    ).toEqual(DEFAULT_QUALITY_SCOPE)

    expect(
      parseQualityScope(
        '#quality?dimension=uniqueness&dimension=validity&page=1.5&page_size=01&check=dq.dbt.daily&check=dq.dbt.amounts',
      ),
    ).toEqual(DEFAULT_QUALITY_SCOPE)

    // Valid keys survive alongside malformed sibling keys.
    expect(parseQualityScope('#quality?dimension=validity&page=-2&object_id=gold.daily_kpis&extra=1')).toEqual({
      ...DEFAULT_QUALITY_SCOPE,
      dimension: 'validity',
      object_id: 'gold.daily_kpis',
    })
  })

  test('preserves valid deep links from Catalog and normalizes programmatic scopes', () => {
    const deep = parseQualityScope('#quality?object_id=reporting.v_daily_kpis&status=failed')
    expect(deep).toEqual({
      tab: 'checks',
      dimension: undefined,
      status: 'failed',
      kind: undefined,
      object_id: 'reporting.v_daily_kpis',
      page: 1,
      pageSize: 50,
      check: undefined,
    })

    expect(
      normalizeQualityScope({
        tab: 'checks',
        object_id: '../etc/passwd',
        page: 999,
        pageSize: 0,
        check: 'not-a-check',
      }),
    ).toEqual(DEFAULT_QUALITY_SCOPE)

    expect(qualityChecksPath({ dimension: 'uniqueness', object_id: 'silver.orders' }, 2, 25)).toBe(
      '/api/v1/quality/checks?dimension=uniqueness&object_id=silver.orders&page=2&page_size=25',
    )
    expect(qualityChecksPath({}, 1, 50)).toBe('/api/v1/quality/checks?page=1&page_size=50')
  })
})

describe('three-state snapshot consistency (agreement, disagreement, unknown)', () => {
  test('agrees across endpoints for the same observed publication, preserving microsecond timestamp equivalence', async () => {
    const api = mockApi('retained')
    const [summary, list, detail, evidence] = await Promise.all([
      api.getSummary(),
      api.listChecks({}, 1, 10),
      api.getCheck('dq.dbt.daily'),
      api.getEvidence(),
    ])

    const evaluated = evaluateQualitySnapshots({ summary, checks: list, detail, evidence })
    expect(evaluated.status).toBe('agreement')
    expect(evaluated.canCombine).toBe(true)
    expect(evaluated.suppressCombined).toBe(false)
    expect(evaluated.disagreements).toHaveLength(0)

    // Equivalent timezone offset and fractional precision on published_at still yield agreement.
    const offsetEv = clone(evidence)
    offsetEv.publication.dataset!.published_at = '2020-01-10T01:00:00.000000+01:00'
    const cmpOffset = compareQualitySnapshots(snapshotIdentityOf(summary), snapshotIdentityOf(offsetEv))
    expect(cmpOffset.status).toBe('agreement')
    if (cmpOffset.status === 'agreement') {
      expect(cmpOffset.comparedFields).toContain('published_at')
      expect(cmpOffset.comparedFields).not.toContain('inventory_origin')
    }

    // CheckList omits published_at, so Summary vs CheckList compares only shared fields.
    const cmpList = compareQualitySnapshots(snapshotIdentityOf(summary), snapshotIdentityOf(list))
    expect(cmpList.status).toBe('agreement')
    if (cmpList.status === 'agreement') {
      expect(cmpList.comparedFields).not.toContain('published_at')
      expect(cmpList.comparedFields).toContain('inventory_digest')
    }
  })

  test('distinguishes confirmed publication drift (version or 1us timestamp) from availability, evidence, and inventory changes', async () => {
    const api = mockApi('retained')
    const [summary, list, evidence] = await Promise.all([
      api.getSummary(),
      api.listChecks({}, 1, 10),
      api.getEvidence(),
    ])

    // 1. Different dataset_version -> publication_drift.
    const otherVersion = clone(list)
    otherVersion.dataset_version = `synthetic-${'c'.repeat(64)}-${'b'.repeat(64)}`
    const versionDrift = compareQualitySnapshots(snapshotIdentityOf(summary), snapshotIdentityOf(otherVersion))
    expect(versionDrift).toMatchObject({ status: 'disagreement', kind: 'publication_drift', fields: ['dataset_version'] })

    // 2. Same dataset_version, 1-microsecond difference -> publication_drift.
    const plus1us = clone(evidence)
    plus1us.publication.dataset!.published_at = '2020-01-10T00:00:00.000001Z'
    const microDrift = compareQualitySnapshots(snapshotIdentityOf(summary), snapshotIdentityOf(plus1us))
    expect(microDrift).toMatchObject({ status: 'disagreement', kind: 'publication_drift', fields: ['published_at'] })

    // 3. Same dataset_version, availability changed -> availability_change (not publication_drift).
    const unavailableList = await mockApi('unavailable').listChecks({}, 1, 10)
    const availChange = compareQualitySnapshots(snapshotIdentityOf(summary), snapshotIdentityOf(unavailableList))
    expect(availChange).toMatchObject({
      status: 'disagreement',
      kind: 'availability_change',
      fields: ['evidence_availability'],
    })

    // 4. Same dataset_version and availability, different rejection_code -> availability_change.
    const invSummary = await mockApi('invalid').getSummary()
    const invEvidence = clone(await mockApi('invalid').getEvidence())
    invEvidence.publication.evidence.rejection_code = 'digest'
    expect(compareQualitySnapshots(snapshotIdentityOf(invSummary), snapshotIdentityOf(invEvidence))).toMatchObject({
      status: 'disagreement',
      kind: 'availability_change',
      fields: ['rejection_code'],
    })

    // 5. Same dataset_version and retained, different evidence_digest -> evidence_drift.
    const otherDigest = clone(list)
    otherDigest.evidence_digest = '0'.repeat(64)
    expect(compareQualitySnapshots(snapshotIdentityOf(summary), snapshotIdentityOf(otherDigest))).toMatchObject({
      status: 'disagreement',
      kind: 'evidence_drift',
      fields: ['evidence_digest'],
    })

    // 6. Same dataset_version and availability, different inventory_digest -> inventory_drift.
    const otherInv = clone(list)
    otherInv.inventory_digest = 'f'.repeat(64)
    expect(compareQualitySnapshots(snapshotIdentityOf(summary), snapshotIdentityOf(otherInv))).toMatchObject({
      status: 'disagreement',
      kind: 'inventory_drift',
      fields: ['inventory_digest'],
    })
  })

  test('missing or unobserved publication identity always returns unknown, never agreement or disagreement', async () => {
    const retainedSummary = await mockApi('retained').getSummary()
    const [unobsSummary, unobsList, unobsEvidence] = await Promise.all([
      mockApi('unobserved').getSummary(),
      mockApi('unobserved').listChecks({}, 1, 10),
      mockApi('unobserved').getEvidence(),
    ])

    // Both unobserved -> unknown.
    expect(compareQualitySnapshots(snapshotIdentityOf(unobsSummary), snapshotIdentityOf(unobsList)).status).toBe('unknown')
    const bothUnobs = evaluateQualitySnapshots({ summary: unobsSummary, checks: unobsList, evidence: unobsEvidence })
    expect(bothUnobs.status).toBe('unknown')
    expect(bothUnobs.canCombine).toBe(false)
    expect(bothUnobs.suppressCombined).toBe(true)
    expect(bothUnobs.disagreements).toHaveLength(0)

    // One observed, one unobserved -> unknown (not publication_drift, not agreement).
    const mixed = compareQualitySnapshots(snapshotIdentityOf(retainedSummary), snapshotIdentityOf(unobsList))
    expect(mixed.status).toBe('unknown')

    // Missing unloaded response -> unknown, suppressCombined stays false for single loaded response.
    const single = evaluateQualitySnapshots({ summary: retainedSummary })
    expect(single.status).toBe('unknown')
    expect(single.canCombine).toBe(false)
    expect(single.suppressCombined).toBe(false)

    // Missing published_at on an otherwise matching snapshot -> unknown.
    const sId = snapshotIdentityOf(retainedSummary)
    expect(compareQualitySnapshots({ ...sId, published_at: null }, sId).status).toBe('unknown')
  })

  test('absent or invalid timestamps never mask confirmed disagreements in other comparable fields', async () => {
    const api = mockApi('retained')
    const [summary, evidence] = await Promise.all([api.getSummary(), api.getEvidence()])
    const sId = snapshotIdentityOf(summary)
    const eId = snapshotIdentityOf(evidence)

    // Missing published_at must NOT mask an evidence_digest disagreement.
    expect(
      compareQualitySnapshots({ ...sId, published_at: null }, { ...eId, evidence_digest: '0'.repeat(64) }),
    ).toMatchObject({ status: 'disagreement', kind: 'evidence_drift', fields: ['evidence_digest'] })

    // Invalid published_at must NOT mask an availability change.
    expect(
      compareQualitySnapshots({ ...sId, published_at: 'not-a-date' }, { ...eId, evidence_availability: 'unavailable' }),
    ).toMatchObject({ status: 'disagreement', kind: 'availability_change', fields: ['evidence_availability'] })

    // CheckList lacks published_at and has null evidence_digest in not_retained, yet inventory_digest drift is still caught.
    const notRetainedApi = mockApi('not_retained')
    const [nrSummary, nrList] = await Promise.all([notRetainedApi.getSummary(), notRetainedApi.listChecks({}, 1, 10)])
    const driftedList = clone(nrList)
    driftedList.inventory_digest = 'f'.repeat(64)
    expect(compareQualitySnapshots(snapshotIdentityOf(nrSummary), snapshotIdentityOf(driftedList))).toMatchObject({
      status: 'disagreement',
      kind: 'inventory_drift',
      fields: ['inventory_digest'],
    })

    // Unobserved responses with differing inventory_digest still surface confirmed inventory_drift.
    const [uSummary, uList] = await Promise.all([
      mockApi('unobserved').getSummary(),
      mockApi('unobserved').listChecks({}, 1, 10),
    ])
    const driftedUnobsList = clone(uList)
    driftedUnobsList.inventory_digest = 'e'.repeat(64)
    expect(compareQualitySnapshots(snapshotIdentityOf(uSummary), snapshotIdentityOf(driftedUnobsList))).toMatchObject({
      status: 'disagreement',
      kind: 'inventory_drift',
      fields: ['inventory_digest'],
    })
  })

  test('missing fields are never treated as equal values, insufficient evidence yields unknown (not publication drift), and unloaded tabs never warn', async () => {
    const nrApi = mockApi('not_retained')
    const [nrSummary, nrList, nrDetail, nrEvidence] = await Promise.all([
      nrApi.getSummary(),
      nrApi.listChecks({}, 1, 10),
      nrApi.getCheck('dq.dbt.daily'),
      nrApi.getEvidence(),
    ])

    // Summary vs Evidence in not_retained agree via dataset_version + published_at, without counting null fields as equal.
    const sumVsEv = compareQualitySnapshots(snapshotIdentityOf(nrSummary), snapshotIdentityOf(nrEvidence))
    expect(sumVsEv.status).toBe('agreement')
    if (sumVsEv.status === 'agreement') {
      expect(sumVsEv.comparedFields).toContain('dataset_version')
      expect(sumVsEv.comparedFields).toContain('published_at')
      expect(sumVsEv.comparedFields).not.toContain('evidence_digest')
      expect(sumVsEv.comparedFields).not.toContain('invocation_id')
      expect(sumVsEv.comparedFields).not.toContain('rejection_code')
    }

    // CheckList and CheckDetail omit published_at and have null evidence_digest in not_retained -> insufficient evidence -> unknown.
    const sumVsList = compareQualitySnapshots(snapshotIdentityOf(nrSummary), snapshotIdentityOf(nrList))
    const listVsDetail = compareQualitySnapshots(snapshotIdentityOf(nrList), snapshotIdentityOf(nrDetail))
    expect(sumVsList.status).toBe('unknown')
    expect(listVsDetail.status).toBe('unknown')

    const evalNrChecks = evaluateQualitySnapshots({ summary: nrSummary, checks: nrList, detail: nrDetail })
    expect(evalNrChecks.status).toBe('unknown')
    expect(evalNrChecks.disagreements).toEqual([])
    expect(evalNrChecks.hasPublicationDrift).toBe(false)
    expect(evalNrChecks.hasAvailabilityChange).toBe(false)
    expect(evalNrChecks.hasEvidenceDrift).toBe(false)
    expect(evalNrChecks.hasInventoryDrift).toBe(false)

    // Evidence Inspector labels unknown as Unknown, never as confirmed publication drift.
    const unknownEvSource = qualityEvidence({
      scope: DEFAULT_QUALITY_SCOPE,
      filter: {},
      summary: { data: nrSummary, loading: false },
      checks: { data: nrList, loading: false },
      detail: { data: nrDetail, loading: false },
      evidence: { loading: false },
      snapshot: evalNrChecks,
      provenance: 'api',
    })!
    const snapText = unknownEvSource.scope.facts.find((f) => f.label === 'Cross-request snapshot')?.value ?? ''
    expect(snapText).toContain('Unknown')
    expect(snapText).not.toContain('publication drift')

    // Unloaded optional tabs (evidence tab not opened, detail not selected) produce agreement with zero warnings.
    const retApi = mockApi('retained')
    const [retSummary, retList] = await Promise.all([retApi.getSummary(), retApi.listChecks({}, 1, 10)])
    const checksTabOnly = evaluateQualitySnapshots({ summary: retSummary, checks: retList })
    expect(checksTabOnly.status).toBe('agreement')
    expect(checksTabOnly.disagreements).toEqual([])
    expect(checksTabOnly.suppressCombined).toBe(false)

    // Unloaded checks tab while on evidence tab in not_retained produces agreement with zero warnings.
    const evidenceTabOnly = evaluateQualitySnapshots({ summary: nrSummary, evidence: nrEvidence })
    expect(evidenceTabOnly.status).toBe('agreement')
    expect(evidenceTabOnly.disagreements).toEqual([])
    expect(evidenceTabOnly.suppressCombined).toBe(false)
  })
})

describe('useQuality hook: URL sync, pagination resets, Back/Forward, races, cancellation, retries, and snapshot state', () => {
  test('resets page to 1 when filters or pageSize change, preserves filters on setPage, and honors Back/Forward navigation', async () => {
    window.history.replaceState(null, '', '#quality?object_id=gold.fct_orders')
    const { result } = renderHook(() => useQuality(mockApi('retained')))

    await waitFor(() => expect(result.current.checks.data).toBeDefined())
    expect(result.current.scope.object_id).toBe('gold.fct_orders')
    expect(result.current.checks.data!.items.every((i) => i.objects.includes('gold.fct_orders'))).toBe(true)

    act(() => result.current.setPageSize(2))
    act(() => result.current.setPage(2))
    expect(result.current.scope.page).toBe(2)
    expect(window.location.hash).toContain('page=2')
    expect(window.location.hash).toContain('object_id=gold.fct_orders')

    // Changing any filter resets page to 1.
    act(() => result.current.setFilter({ kind: 'dbt_singular' }))
    expect(result.current.scope.page).toBe(1)
    expect(result.current.scope.kind).toBe('dbt_singular')
    expect(window.location.hash).not.toContain('page=2')

    // Selecting a check and switching tabs pushes history entries; popstate/hashchange restores them.
    act(() => result.current.selectCheck('dq.dbt.daily'))
    await waitFor(() => expect(result.current.detail.data?.definition.id).toBe('dq.dbt.daily'))
    expect(window.location.hash).toContain('check=dq.dbt.daily')

    act(() => result.current.setTab('evidence'))
    await waitFor(() => expect(result.current.evidence.data).toBeDefined())
    expect(window.location.hash).toContain('tab=evidence')

    // Simulate Back navigation to the checks tab URL.
    act(() => {
      window.history.replaceState(null, '', '#quality?object_id=gold.fct_orders&page_size=2&check=dq.dbt.daily')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(result.current.scope.tab).toBe('checks')
    expect(result.current.scope.check).toBe('dq.dbt.daily')

    // Hash changes to another route must be ignored.
    act(() => {
      window.history.replaceState(null, '', '#catalog?layer=gold')
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    expect(result.current.scope.object_id).toBe('gold.fct_orders')

    // clearFilters removes all filters and resets page.
    act(() => {
      window.history.replaceState(null, '', '#quality?dimension=uniqueness&page=2')
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    expect(result.current.scope.page).toBe(2)
    act(() => result.current.clearFilters())
    expect(result.current.scope).toMatchObject({ dimension: undefined, status: undefined, kind: undefined, object_id: undefined, page: 1 })
  })

  test('aborts superseded check detail and check list requests so old responses never overwrite newer selections', async () => {
    const base = mockTransport('retained')
    const slowDetail = deferred<unknown>()
    const detailSignals: Record<string, AbortSignal> = {}
    const slowList = deferred<unknown>()
    const listSignals: AbortSignal[] = []

    const transport: QualityTransport = {
      ...base,
      async listChecks(filter, page, pageSize, signal) {
        listSignals.push(signal!)
        if (filter.dimension === 'completeness') {
          await slowList.promise
        }
        return base.listChecks(filter, page, pageSize, signal)
      },
      async getCheck(id, signal) {
        detailSignals[id] = signal!
        if (id === 'dq.dbt.amounts') {
          await slowDetail.promise
        }
        return base.getCheck(id, signal)
      },
    }

    const { result } = renderHook(() => useQuality(validatedQuality(transport)))
    await waitFor(() => expect(result.current.checks.data).toBeDefined())

    // Race check detail: slow dq.dbt.amounts -> fast dq.dbt.daily.
    act(() => result.current.selectCheck('dq.dbt.amounts'))
    await waitFor(() => expect(detailSignals['dq.dbt.amounts']).toBeDefined())
    act(() => result.current.selectCheck('dq.dbt.daily'))
    await waitFor(() => expect(result.current.detail.data?.definition.id).toBe('dq.dbt.daily'))
    expect(detailSignals['dq.dbt.amounts'].aborted).toBe(true)

    await act(async () => {
      slowDetail.resolve(undefined)
      await Promise.resolve()
    })
    expect(result.current.detail.data?.definition.id).toBe('dq.dbt.daily')

    // Race check list: slow completeness filter -> fast uniqueness filter.
    act(() => result.current.setFilter({ dimension: 'completeness' }))
    await waitFor(() => expect(listSignals).toHaveLength(2))
    act(() => result.current.setFilter({ dimension: 'uniqueness' }))
    await waitFor(() => expect(result.current.checks.data?.items.every((i) => i.dimension === 'uniqueness')).toBe(true))
    expect(listSignals[1].aborted).toBe(true)

    await act(async () => {
      slowList.resolve(undefined)
      await Promise.resolve()
    })
    expect(result.current.checks.data?.items.every((i) => i.dimension === 'uniqueness')).toBe(true)
  })

  test('drops late successful responses from transports that ignore AbortSignal across detail, list, and reloadAll', async () => {
    const base = mockTransport('retained')
    const slowDetail = deferred<unknown>()
    const slowList = deferred<unknown>()
    const slowSummary = deferred<unknown>()
    let summaryCalls = 0
    let staleDetailResolved = false
    let staleListResolved = false
    let staleSummaryResolved = false

    // Transport deliberately ignores AbortSignal and resolves late with valid, non-aborted payloads.
    const ignoringTransport: QualityTransport = {
      async getSummary() {
        summaryCalls++
        const call = summaryCalls
        if (call === 1) {
          await slowSummary.promise
          staleSummaryResolved = true
          const old = clone((await base.getSummary()) as QualitySummary)
          old.publication.dataset!.dataset_version = `synthetic-${'4'.repeat(64)}-${'b'.repeat(64)}`
          return old
        }
        return base.getSummary()
      },
      async listChecks(filter, page, pageSize) {
        if (filter.dimension === 'completeness') {
          await slowList.promise
          staleListResolved = true
          return base.listChecks(filter, page, pageSize)
        }
        return base.listChecks(filter, page, pageSize)
      },
      async getCheck(id) {
        if (id === 'dq.dbt.amounts') {
          await slowDetail.promise
          staleDetailResolved = true
          return base.getCheck(id)
        }
        return base.getCheck(id)
      },
      async getEvidence() {
        return base.getEvidence()
      },
    }

    const { result } = renderHook(() => useQuality(validatedQuality(ignoringTransport)))
    await waitFor(() => expect(summaryCalls).toBe(1))

    // Reload summary while call #1 is still pending -> call #2 settles first, then call #1 resolves late with stale version.
    act(() => result.current.reloadAll())
    await waitFor(() => expect(result.current.summary.data).toBeDefined())
    const newerVersion = result.current.summary.data!.publication.dataset!.dataset_version
    await act(async () => {
      slowSummary.resolve(undefined)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(staleSummaryResolved).toBe(true)
    expect(result.current.summary.data?.publication.dataset?.dataset_version).toBe(newerVersion)

    // Race check detail where transport ignores AbortSignal and resolves dq.dbt.amounts after dq.dbt.daily settled.
    act(() => result.current.selectCheck('dq.dbt.amounts'))
    act(() => result.current.selectCheck('dq.dbt.daily'))
    await waitFor(() => expect(result.current.detail.data?.definition.id).toBe('dq.dbt.daily'))
    await act(async () => {
      slowDetail.resolve(undefined)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(staleDetailResolved).toBe(true)
    expect(result.current.detail.data?.definition.id).toBe('dq.dbt.daily')

    // Race check list where transport ignores AbortSignal and resolves completeness after uniqueness settled.
    act(() => result.current.setFilter({ dimension: 'completeness' }))
    act(() => result.current.setFilter({ dimension: 'uniqueness' }))
    await waitFor(() => expect(result.current.checks.data?.items.every((i) => i.dimension === 'uniqueness')).toBe(true))
    await act(async () => {
      slowList.resolve(undefined)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(staleListResolved).toBe(true)
    expect(result.current.checks.data?.items.every((i) => i.dimension === 'uniqueness')).toBe(true)
  })

  test('supports targeted retries without refetching healthy resources and coordinated reloadAll for snapshot recovery', async () => {
    const base = mockTransport('retained')
    let summaryCalls = 0
    let checksCalls = 0
    let checksDown = true
    let driftChecks = false

    const transport: QualityTransport = {
      ...base,
      async getSummary(s) {
        summaryCalls++
        return base.getSummary(s)
      },
      async listChecks(f, p, ps, s) {
        checksCalls++
        if (checksDown) throw new ApiError(503, 'DATA_UNAVAILABLE', 'Checks endpoint temporarily down.', 'req-503')
        const res = clone((await base.listChecks(f, p, ps, s)) as QualityCheckList)
        if (driftChecks) {
          res.dataset_version = `synthetic-${'7'.repeat(64)}-${'b'.repeat(64)}`
        }
        return res
      },
    }

    const { result } = renderHook(() => useQuality(validatedQuality(transport)))
    await waitFor(() => expect(result.current.summary.data).toBeDefined())
    await waitFor(() => expect(result.current.checks.error?.code).toBe('DATA_UNAVAILABLE'))
    expect(summaryCalls).toBe(1)
    expect(checksCalls).toBe(1)

    // Targeted retry of checks only: summary stays loaded and is not refetched.
    checksDown = false
    driftChecks = true
    act(() => result.current.checks.reload())
    await waitFor(() => expect(result.current.checks.data).toBeDefined())
    expect(summaryCalls).toBe(1)
    expect(checksCalls).toBe(2)

    // Snapshot disagreement detected while both responses stay independently preserved.
    expect(result.current.snapshot.status).toBe('disagreement')
    expect(result.current.snapshot.hasPublicationDrift).toBe(true)
    expect(result.current.snapshot.suppressCombined).toBe(true)
    expect(result.current.summary.data).toBeDefined()
    expect(result.current.checks.data).toBeDefined()

    // Coordinated Reload All refreshes active resources and restores agreement.
    driftChecks = false
    act(() => result.current.reloadAll())
    await waitFor(() => expect(result.current.snapshot.status).toBe('agreement'))
    expect(summaryCalls).toBe(2)
    expect(checksCalls).toBe(3)
    expect(result.current.snapshot.canCombine).toBe(true)
    expect(result.current.snapshot.suppressCombined).toBe(false)
  })

  test('cancels in-flight checks on tab switch and does not flash stale checks data on return', async () => {
    const base = mockTransport('retained')
    const secondChecks = deferred<unknown>()
    let checksCount = 0

    const transport: QualityTransport = {
      ...base,
      async listChecks(f, p, ps, s) {
        checksCount++
        if (checksCount === 2) await secondChecks.promise
        return base.listChecks(f, p, ps, s)
      },
    }

    const { result } = renderHook(() => useQuality(validatedQuality(transport)))
    await waitFor(() => expect(result.current.checks.data).toBeDefined())

    act(() => result.current.setTab('evidence'))
    await waitFor(() => expect(result.current.evidence.data).toBeDefined())
    expect(result.current.checks.data).toBeUndefined()

    act(() => result.current.setTab('checks'))
    expect(result.current.checks.loading).toBe(true)
    expect(result.current.checks.data).toBeUndefined()

    await act(async () => {
      secondChecks.resolve(undefined)
    })
    await waitFor(() => expect(result.current.checks.data).toBeDefined())
  })
})

describe('presentation labels and Evidence Inspector adapters', () => {
  test('labels cover all contract enums and distinguish zero, not reported, unavailable, and not executed', () => {
    for (const d of QUALITY_DIMENSIONS) expect(DIMENSION_LABELS[d]).toBeTruthy()
    for (const s of QUALITY_STATUSES) expect(STATUS_LABELS[s]).toBeTruthy()
    for (const k of QUALITY_KINDS) expect(KIND_LABELS[k]).toBeTruthy()
    for (const a of QUALITY_AVAILABILITIES) expect(AVAILABILITY_LABELS[a]).toBeTruthy()
    for (const m of QUALITY_MODEL_STATUSES) expect(MODEL_STATUS_LABELS[m]).toBeTruthy()

    expect(formatFailureRows(0, 'passed')).toBe('0 failing rows')
    expect(formatFailureRows(1, 'failed')).toBe('1 failing row')
    expect(formatFailureRows(4, 'failed')).toBe('4 failing rows')
    expect(formatFailureRows(null, 'passed')).toBe('Not reported')
    expect(formatFailureRows(null, 'unavailable')).toBe('Unavailable')
    expect(formatFailureRows(null, 'not_executed')).toBe('Not executed')
    expect(formatFailureRows(null, 'skipped')).toBe('Skipped')
    expect(formatFailureRows(null, 'errored')).toBe('Not reported (errored)')

    expect(formatFailureRowsSummary({ sum_of_reported_rows: 0, reported_for_checks: 0, note: 'n' })).toBe(
      'Not reported (0 checks reported a row count)',
    )
    expect(formatFailureRowsSummary({ sum_of_reported_rows: 0, reported_for_checks: 48, note: 'n' })).toBe(
      '0 across 48 reporting checks',
    )

    expect(formatCompletedAt(null, 'unavailable')).toBe('Unavailable')
    expect(formatCompletedAt(null, 'not_executed')).toBe('Not executed')
    expect(formatCompletedAt(null, 'passed')).toBe('Not recorded')
    expect(formatDatasetSource('olist')).toBe('Olist public dataset')
    expect(formatDatasetSource('synthetic')).toBe('Synthetic fixture')
    expect(formatDatasetSource('weird')).toBe('Unrecognized source (weird)')
  })

  test('distinguishes retained evidence from all checks passing in posture summaries', async () => {
    const allPass = describeQualityPosture(await mockApi('retained').getSummary())
    expect(allPass.retained).toBe(true)
    expect(allPass.allPassed).toBe(true)
    expect(allPass.label).toContain('all declared checks passed')

    const runtimeFailed = describeQualityPosture(await mockApi('retained_runtime_failed').getSummary())
    expect(runtimeFailed.retained).toBe(true)
    expect(runtimeFailed.allPassed).toBe(false)
    expect(runtimeFailed.label).toContain('attention required')
    expect(runtimeFailed.detail).toContain('1 failed')

    const notRetained = describeQualityPosture(await mockApi('not_retained').getSummary())
    expect(notRetained.retained).toBe(false)
    expect(notRetained.allPassed).toBe(false)
    expect(notRetained.label).toBe('Not retained')
  })

  test('qualityEvidence builds check, model, reconciliation, and provenance items with exact GET requests and suppresses combined scope facts on disagreement', async () => {
    const api = mockApi('retained')
    const [summary, checks, detail, evidence] = await Promise.all([
      api.getSummary(),
      api.listChecks({ dimension: 'aggregation_reconciliation' }, 1, 50),
      api.getCheck('dq.dbt.daily'),
      api.getEvidence(),
    ])
    const scope = {
      ...DEFAULT_QUALITY_SCOPE,
      tab: 'evidence' as const,
      dimension: 'aggregation_reconciliation' as const,
      check: 'dq.dbt.daily',
    }
    const agreeing = evaluateQualitySnapshots({ summary, checks, detail, evidence })
    const source = qualityEvidence({
      scope,
      filter: { dimension: 'aggregation_reconciliation' },
      summary: { data: summary, loading: false },
      checks: { data: checks, loading: false },
      detail: { data: detail, loading: false },
      evidence: { data: evidence, loading: false },
      snapshot: agreeing,
      provenance: 'mock',
    })!

    expect(source.scope.provenance).toBe('mock')
    expect(source.scope.facts.some((f) => f.value.includes('synthetic execution evidence'))).toBe(true)
    expect(source.scope.facts.some((f) => f.label === 'Source reconciliation')).toBe(true)
    expect(source.scope.raw).toEqual([
      'GET /api/v1/quality  (answered)',
      'GET /api/v1/quality/checks?dimension=aggregation_reconciliation&page=1&page_size=50  (inactive (Models & Reconciliation tab))',
      'GET /api/v1/quality/checks/dq.dbt.daily  (answered)',
      'GET /api/v1/quality/evidence  (answered)',
    ])

    const checkItem = source.items['check:dq.dbt.daily']
    expect(checkItem.facts).toContainEqual({ label: 'Expected condition', value: detail.definition.expected })
    expect(checkItem.facts).toContainEqual({ label: 'Failure rows', value: '0 failing rows' })
    expect(checkItem.facts).toContainEqual({ label: 'Evidence reference', value: 'test.datapilot.daily' })
    expect(checkItem.raw).toEqual(['GET /api/v1/quality/checks/dq.dbt.daily  (answered)'])

    expect(source.items['evidence:publication'].facts).toContainEqual({ label: 'dbt version', value: '1.10.15' })
    expect(source.items['evidence:publication'].summary).toMatch(/Synthetic fixture stand-in/)
    expect(source.items['evidence:publication'].facts).toContainEqual({
      label: 'Models & reconciliation',
      value: 'All recorded models succeeded and 9/9 source files reconciled (check gates reported separately)',
    })
    expect(source.items['model:gold.daily_kpis'].value).toBe('Succeeded')
    expect(source.items['model:gold.daily_kpis'].summary).toMatch(/no live dbt run was executed/i)
    expect(source.items['model:gold.daily_kpis'].why).toMatch(/no live dbt run_results/i)
    expect(source.items['reconciliation:totals'].value).toBe('9 / 9 reconciled')
    expect(source.items['reconciliation:totals'].why).toMatch(/no warehouse candidate\.reconciliation/i)
    expect(source.items['reconciliation:olist_orders_dataset.csv'].facts).toContainEqual({ label: 'Reconciled', value: 'Yes' })
    expect(source.items['reconciliation:olist_orders_dataset.csv'].why).toMatch(/no warehouse candidate\.reconciliation/i)

    // When summary fails, qualityEvidence still remains inspectable for loaded checks/detail and preserves pairwise disagreement.
    const driftedDetail: QualityCheckDetail = clone(detail)
    driftedDetail.dataset_version = `synthetic-${'6'.repeat(64)}-${'b'.repeat(64)}`
    const degradedSnap = evaluateQualitySnapshots({ checks, detail: driftedDetail })
    const degradedSource = qualityEvidence({
      scope: { ...DEFAULT_QUALITY_SCOPE, check: 'dq.dbt.daily' },
      filter: {},
      summary: { error: new ApiError(500, 'INTERNAL_ERROR', 'Summary failed.', 'req-s500'), loading: false },
      checks: { data: checks, loading: false },
      detail: { data: driftedDetail, loading: false },
      evidence: { loading: false },
      snapshot: degradedSnap,
      provenance: 'api',
    })!
    expect(degradedSource).toBeDefined()
    expect(degradedSource.scope.value).toBe('Summary unavailable')
    expect(degradedSource.scope.facts.find((f) => f.label === 'Cross-request snapshot')?.value).toContain('publication drift')
    expect(degradedSource.items['check:dq.dbt.daily'].facts.some((f) => f.label === 'Snapshot warning')).toBe(true)

    // On snapshot disagreement, combined reconciliation fact is suppressed from scope while items remain inspectable with warnings.
    const driftedEvidence: QualityEvidence = clone(evidence)
    driftedEvidence.publication.dataset!.published_at = '2020-01-10T00:00:00.000001Z'
    const disagreed = evaluateQualitySnapshots({ summary, evidence: driftedEvidence })
    const suppressed = qualityEvidence({
      scope,
      filter: {},
      summary: { data: summary, loading: false },
      checks: { loading: false },
      detail: { loading: false },
      evidence: { data: driftedEvidence, loading: false },
      snapshot: disagreed,
      provenance: 'api',
    })!

    expect(suppressed.scope.provenance).toBe('api')
    expect(suppressed.scope.facts.some((f) => f.label === 'Source reconciliation')).toBe(false)
    expect(suppressed.scope.facts.find((f) => f.label === 'Cross-request snapshot')?.value).toContain('publication drift')
    expect(suppressed.items['evidence:publication'].facts.some((f) => f.label === 'Snapshot warning')).toBe(true)

    // Non-retained evidence still produces an honest publication item without claiming execution.
    const notRetainedEv = await mockApi('not_retained').getEvidence()
    const notRetainedSum: QualitySummary = await mockApi('not_retained').getSummary()
    const histSource = qualityEvidence({
      scope: { ...DEFAULT_QUALITY_SCOPE, tab: 'evidence' },
      filter: {},
      summary: { data: notRetainedSum, loading: false },
      checks: { loading: false },
      detail: { loading: false },
      evidence: { data: notRetainedEv, loading: false },
      snapshot: evaluateQualitySnapshots({ summary: notRetainedSum, evidence: notRetainedEv }),
      provenance: 'api',
    })!
    expect(histSource.items['evidence:publication'].value).toBe('No retained record')
    expect(histSource.items['reconciliation:totals']).toBeUndefined()
  })
})
