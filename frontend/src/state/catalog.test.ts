import { validatedCatalog } from '../api/catalog-validate'
import type { CatalogLineage, CatalogObjectDetail } from '../api/catalog-types'
import { ApiError } from '../api/errors'
import { createMockCatalogApi } from '../mock/catalog'
import { catalogHash, compareNeighbours, loadObjects, MAX_LOAD_PAGES, parseCatalogScope, publicationAgreement, searchObjects } from './useCatalog'

const api = (s?: Parameters<typeof createMockCatalogApi>[0]) => validatedCatalog(createMockCatalogApi(s, { latency: 0 }))
const signal = new AbortController().signal
const clone = <T,>(v: T): T => structuredClone(v)

describe('URL scope', () => {
  test('round-trips filters, search and object', () => {
    const s = { layer: 'gold', type: 'table', q: 'daily kpis', object: 'gold.daily_kpis' } as const
    expect(parseCatalogScope(catalogHash(s))).toEqual(s)
    expect(catalogHash({ q: '' })).toBe('#catalog')
  })
  test('accepts only known values; unknown, repeated or malformed ones fall back', () => {
    expect(parseCatalogScope('#catalog?layer=platinum&type=table&object=Gold.Orders')).toEqual({ layer: undefined, type: 'table', q: '', object: undefined })
    expect(parseCatalogScope('#catalog?layer=gold&layer=silver&object=gold.a&object=gold.b')).toEqual({ layer: undefined, type: undefined, q: '', object: undefined })
    expect(parseCatalogScope(`#catalog?q=${'x'.repeat(81)}`).q).toBe('')
    expect(parseCatalogScope('#catalog?object=gold.a/../b').object).toBeUndefined()
  })
})

describe('search over loaded objects', () => {
  const items = [
    { id: 'gold.daily_kpis', name: 'daily_kpis', layer: 'gold', type: 'table', description: 'One row per day' },
    { id: 'silver.orders', name: 'orders', layer: 'silver', type: 'table', description: null },
  ] as const
  test('every word must appear in id, name or description, case-insensitively', () => {
    expect(searchObjects([...items], 'GOLD day').map((o) => o.id)).toEqual(['gold.daily_kpis'])
    expect(searchObjects([...items], 'orders').map((o) => o.id)).toEqual(['silver.orders'])
    expect(searchObjects([...items], 'gold orders')).toEqual([])
    expect(searchObjects([...items], '   ')).toHaveLength(2)
  })
  test('does not search columns or lineage', async () => {
    const all = (await api().listObjects({}, 1, 100)).items
    expect(searchObjects(all, 'order_id')).toEqual([]) // a column name, present in the detail but not in the list
  })
})

describe('loading every page', () => {
  test('pages of 100 are combined from one catalog version', async () => {
    const out = await loadObjects(api(), {}, signal)
    expect(out.items).toHaveLength(50); expect(out.total).toBe(50)
  })
  test('a catalog that changes between pages is an error, not a mixed list', async () => {
    const base = createMockCatalogApi(undefined, { latency: 0 })
    let n = 0
    const raw = { ...base, async listObjects(...a: Parameters<typeof base.listObjects>) {
      const r = clone(await base.listObjects(...a)) as { catalog_version: string; total_items: number }
      r.total_items = 150 // pretend three pages exist, and that the second answers from another catalog
      if (++n === 2) r.catalog_version = 'f'.repeat(64)
      return r
    } }
    await expect(loadObjects(validatedCatalog(raw as typeof base), {}, signal)).rejects.toMatchObject({ code: 'SNAPSHOT_CHANGED' })
  })
  test('loading stops at the page cap and reports the full total', async () => {
    const base = createMockCatalogApi(undefined, { latency: 0 })
    const calls: number[] = []
    const big = { ...base, async listObjects(_f: Parameters<typeof base.listObjects>[0], page: number) {
      calls.push(page)
      return { catalog_version: 'a'.repeat(64), page, page_size: 100, total_items: 5000, items: Array.from({ length: 100 }, (_, i) => ({ id: `gold.o${page}_${i}`, name: 'o', layer: 'gold', type: 'table', description: null })) }
    } }
    const out = await loadObjects(big as unknown as ReturnType<typeof validatedCatalog>, {}, signal)
    expect(calls).toHaveLength(MAX_LOAD_PAGES); expect(out.items).toHaveLength(MAX_LOAD_PAGES * 100); expect(out.total).toBe(5000)
  })
})

describe('detail and lineage are compared only when comparable and complete', () => {
  const both = async (id: string, s?: Parameters<typeof createMockCatalogApi>[0]) => {
    const a = api(s)
    return [await a.getObject(id), await a.getLineage(id, 'both', 1)] as [CatalogObjectDetail, CatalogLineage]
  }
  const dropped = (d: CatalogObjectDetail, l: CatalogLineage) => {
    const l2 = clone(l), gone = l2.nodes.find((n) => (n.hops ?? 0) > 0)!.id
    l2.nodes = l2.nodes.filter((n) => n.id !== gone); l2.edges = l2.edges.filter((e) => e.source !== gone && e.target !== gone)
    return { l2, gone, d }
  }
  test('agreeing responses are consistent', async () => {
    const [d, l] = await both('gold.fct_orders')
    expect(compareNeighbours(d, l)).toEqual({ kind: 'consistent' })
  })
  test('a neighbour missing from a complete, comparable lineage is a mismatch naming it', async () => {
    const [d, l] = await both('gold.fct_orders')
    const { l2, gone } = dropped(d, l)
    const c = compareNeighbours(d, l2)
    expect(c).toMatchObject({ kind: 'mismatch', downstream: { onlyDetail: [gone], onlyLineage: [] } })
  })
  test('the same difference is NOT flagged when the lineage is truncated', async () => {
    const [d, l] = await both('gold.fct_orders')
    const { l2 } = dropped(d, l)
    l2.truncated = true
    expect(compareNeighbours(d, l2)).toMatchObject({ kind: 'not_comparable', reason: expect.stringMatching(/truncated/) })
  })
  test('nor across catalog versions, other directions, other depths or other objects', async () => {
    const [d, l] = await both('gold.fct_orders')
    const { l2 } = dropped(d, l)
    const reason = (m: Partial<CatalogLineage>) => (compareNeighbours(d, { ...l2, ...m }) as { reason?: string }).reason
    expect(reason({ catalog_version: 'f'.repeat(64) })).toMatch(/different catalog versions/)
    expect(reason({ direction: 'upstream' })).toMatch(/one hop in both directions/)
    expect(reason({ depth: 2 })).toMatch(/one hop in both directions/)
    expect(reason({ focus: 'gold.dim_date' })).toMatch(/different object/)
  })
  test('the truncated scenario reaches the same verdict end to end', async () => {
    const [d, l] = await both('gold.fct_orders', 'truncated')
    expect(l.truncated).toBe(true)
    expect(compareNeighbours(d, l).kind).toBe('not_comparable')
  })
})

describe('publication identity across requests', () => {
  test('dataset versions are combined only when equal', async () => {
    const a = api(), s = await a.getSummary(), d = await a.getObject('reporting.v_daily_kpis')
    expect(publicationAgreement(s, d)).toBe('same')
    const other = clone(d); other.publication.dataset_version = 'synthetic-other'
    expect(publicationAgreement(s, other)).toBe('differs')
    const later = clone(d); later.publication.published_at = '2020-01-11T00:00:00Z' // same version, republished
    expect(later.publication.dataset_version).toBe(d.publication.dataset_version)
    expect(publicationAgreement(s, later)).toBe('differs')
    const offset = clone(d); offset.publication.published_at = '2020-01-10T01:00:00+01:00' // the same instant, written differently
    expect(publicationAgreement(s, offset)).toBe('same')
    const untimed = clone(d) as { publication: { published_at: string | null } }; untimed.publication.published_at = null
    expect(publicationAgreement(s, untimed as CatalogObjectDetail)).toBe('unknown') // no timestamp: nothing to compare, nothing claimed
    expect(publicationAgreement(s, await a.getObject('silver.orders'))).toBe('unknown')
    expect(publicationAgreement(undefined, d)).toBe('unknown')
  })
})

describe('publication agreement is only claimed where it can be', () => {
  const pair = async () => { const a = api(); return [await a.getSummary(), await a.getObject('reporting.v_daily_kpis')] as const }
  const at = (s: Awaited<ReturnType<typeof pair>>[0], d: Awaited<ReturnType<typeof pair>>[1], summaryTime: string, detailTime: string) => {
    const s2 = clone(s), d2 = clone(d)
    s2.publication.dataset!.published_at = summaryTime; d2.publication.published_at = detailTime
    return publicationAgreement(s2, d2)
  }
  test('different catalog versions are never compared, even when every publication field differs or agrees', async () => {
    const [s, d] = await pair()
    const other = clone(d); other.catalog_version = 'e'.repeat(64)
    expect(publicationAgreement(s, other)).toBe('unknown')
    other.publication.dataset_version = 'synthetic-other'
    expect(publicationAgreement(s, other)).toBe('unknown') // not 'differs': nothing is combined
  })
  test('an object that was not observed gives no agreement, whatever dataset it names', async () => {
    const [s, d] = await pair()
    for (const state of ['not_observed', 'not_observable'] as const) {
      const n = clone(d); n.publication.state = state; n.publication.columns_match = null
      expect(publicationAgreement(s, n)).toBe('unknown')
    }
  })
  test('instants are compared to the microsecond, and across equivalent offsets', async () => {
    const [s, d] = await pair()
    expect(at(s, d, '2020-01-10T00:00:00.000001Z', '2020-01-10T00:00:00.000002Z')).toBe('differs') // equal at millisecond precision
    expect(at(s, d, '2020-01-10T00:00:00.000001Z', '2020-01-10T01:00:00.000001+01:00')).toBe('same')
    expect(at(s, d, '2020-01-10T00:00:00.123456+00:00', '2020-01-10T00:00:00.123456Z')).toBe('same')
    expect(at(s, d, '2020-01-10T00:00:00Z', '2020-01-10T00:00:00.000001Z')).toBe('differs')
  })
})

test('the error type carries NOT_FOUND', () => { expect(new ApiError(404, 'NOT_FOUND', 'x').unavailable).toBe(false) })
