import { createHash } from 'node:crypto'
import { ApiError } from './errors'
import { createHttpCatalogApi } from './http'
import { createApi } from './config'
import { instantMicros, parseDetail, parseLineage, parseList, parseSummary, validatedCatalog } from './catalog-validate'
import { CATALOG_FIXTURE, adjacent, createMockCatalogApi, lineage as project, loadSnapshot, publicationEvidence, type Snapshot } from '../mock/catalog'

const res = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status }))
const mock = (s?: Parameters<typeof createMockCatalogApi>[0]) => createMockCatalogApi(s, { latency: 0 })
const api = (s?: Parameters<typeof createMockCatalogApi>[0]) => validatedCatalog(mock(s))
const clone = <T,>(v: T): T => structuredClone(v)
const msg = (f: () => unknown) => { try { f() } catch (e) { return (e as ApiError).message } return '' }

// The fixture is the real DP-06A artifact; these tests prove it is intact and that the projections follow the contract.
const canon = (v: unknown): unknown => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])])) : v)
let snap: Snapshot
beforeAll(async () => { snap = await loadSnapshot() })

describe('fixture integrity and provenance', () => {
  test('catalog_version is the sha256 of the canonical catalog, recomputed here', () => {
    const body = JSON.stringify(canon({ ...snap, catalog_version: '' }))
    expect(createHash('sha256').update(body).digest('hex')).toBe(snap.catalog_version)
    expect(snap.catalog_version).toBe(CATALOG_FIXTURE.catalog_version)
  })
  test('records its source and counts, and says the manifest cross-check was skipped', () => {
    expect(snap.objects).toHaveLength(CATALOG_FIXTURE.objects)
    expect(snap.edges).toHaveLength(CATALOG_FIXTURE.edges)
    expect(snap.unresolved).toHaveLength(0)
    expect(CATALOG_FIXTURE.source_commit).toMatch(/^3d887cb/)
    expect(CATALOG_FIXTURE.manifest_cross_check).toBe('skipped')
  })
  test('every edge joins two catalog objects and has the source->target id', () => {
    const ids = new Set(snap.objects.map((o) => o.id))
    for (const e of snap.edges) { expect(ids.has(e.source) && ids.has(e.target)).toBe(true); expect(e.id).toBe(`${e.source}->${e.target}`) }
  })
})

describe('the four endpoints, projected from the fixture, pass the validators', () => {
  test('summary counts add up and publication is the fixture stand-in', async () => {
    const s = await api().getSummary()
    expect(s).toMatchObject({ schema_version: 'dp06a-2', catalog_version: CATALOG_FIXTURE.catalog_version, counts: { objects: 50, edges: 79, unresolved: 0 } })
    expect(s.publication.state).toBe('observed')
    expect(s.publication.claims.map((c) => c.claim)).toEqual(['dataset_identity', 'identity_consistency', 'definitions_revision_correspondence', 'reporting_view_columns', 'transformation_execution', 'publisher_gate'])
    expect(s.publication.claims.find((c) => c.claim === 'transformation_execution')?.status).toBe('not_established')
  })
  test('list: server filters only layer and type, total_items is the filtered count, pages slice it', async () => {
    const all = await api().listObjects({}, 1, 100)
    expect(all).toMatchObject({ total_items: 50, page: 1, page_size: 100 })
    const gold = await api().listObjects({ layer: 'gold' }, 1, 100)
    expect(gold.items.length).toBe(gold.total_items)
    expect(gold.items.every((o) => o.layer === 'gold')).toBe(true)
    const p2 = await api().listObjects({}, 2, 20)
    expect(p2.items).toHaveLength(20)
    expect(p2.items[0].id).toBe(all.items[20].id)
    expect((await api().listObjects({}, 4, 20)).items).toHaveLength(0)
  })
  test('detail: neighbours match the contract example (reporting.v_daily_kpis)', async () => {
    const d = await api().getObject('reporting.v_daily_kpis')
    expect(d.upstream).toEqual(['gold.daily_kpis'])
    expect(d.downstream).toHaveLength(11)
    expect(d.publication).toMatchObject({ state: 'observed', columns_match: true })
    expect((await api().getObject('silver.orders')).publication).toEqual({ state: 'not_observable', columns_match: null, dataset_version: null, published_at: null })
  })
  test('lineage: depth 4 upstream of metric.gmv_brl matches the backend run, untruncated', async () => {
    const l = await api().getLineage('metric.gmv_brl', 'upstream', 4)
    expect([l.nodes.length, l.edges.length, l.truncated, Math.min(...l.nodes.map((n) => n.hops ?? 0))]).toEqual([16, 20, false, -4])
  })
  test('unknown ids answer NOT_FOUND, malformed ids and parameters answer VALIDATION_ERROR', async () => {
    await expect(api().getObject('gold.nope')).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
    await expect(api().getLineage('gold.nope', 'both', 1)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(api().getObject('Gold.Orders')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await expect(api().listObjects({}, 0, 50)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await expect(api().listObjects({}, 1, 101)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await expect(api().getLineage('gold.fct_orders', 'both', 11)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  })
})

describe('truncation semantics', () => {
  test('immediate lineage of a hub is complete in the real catalog', () => {
    const l = project(snap, 'gold.fct_orders', 'both', 1)
    expect(l.truncated).toBe(false)
    expect(l.nodes.find((n) => n.id === 'gold.fct_orders')?.hops).toBe(0)
    const [up, down] = adjacent(snap, 'gold.fct_orders')
    expect(l.nodes.filter((n) => (n.hops ?? 0) < 0).map((n) => n.id).sort()).toEqual(up)
    expect(l.nodes.filter((n) => (n.hops ?? 0) > 0).map((n) => n.id).sort()).toEqual(down)
  })
  test('over the node limit the nearest nodes are kept, ties by id, edges need both ends, and truncated is true', () => {
    const full = project(snap, 'gold.fct_orders', 'both', 10, 200)
    const cut = project(snap, 'gold.fct_orders', 'both', 10, 6)
    expect(full.truncated).toBe(false)
    expect(cut.truncated).toBe(true)
    expect(cut.nodes).toHaveLength(6)
    const kept = new Set(cut.nodes.map((n) => n.id))
    expect(cut.edges.every((e) => kept.has(e.source) && kept.has(e.target))).toBe(true)
    const farthestKept = Math.max(...cut.nodes.map((n) => Math.abs(n.hops!)))
    expect(full.nodes.filter((n) => !kept.has(n.id)).every((n) => Math.abs(n.hops!) >= farthestKept)).toBe(true)
  })
  test('no focus returns the whole graph with null hops', () => {
    const l = project(snap, null, 'both', 3)
    expect(l.nodes).toHaveLength(50); expect(l.nodes.every((n) => n.hops === null)).toBe(true); expect(l.edges).toHaveLength(79)
  })
  test('the truncated scenario goes through the same rule and is validated like any answer', async () => {
    const l = await api('truncated').getLineage('gold.fct_orders', 'both', 10)
    expect(l.truncated).toBe(true); expect(l.nodes).toHaveLength(6)
  })
  test('the unresolved scenario carries entries marked as synthetic, only for nodes inside the view', async () => {
    const l = await api('unresolved').getLineage('silver.orders', 'both', 1)
    expect(l.unresolved.map((u) => u.object_id)).toContain('silver.orders')
    expect(l.unresolved.every((u) => u.source.includes('synthetic fixture'))).toBe(true)
    expect((await api('unresolved').getLineage('bronze.files', 'both', 1)).unresolved).toHaveLength(0)
  })
})

describe('publication evidence', () => {
  test('without an observation every claim is unavailable and execution is not established', () => {
    const p = publicationEvidence(snap, null)
    expect(p).toMatchObject({ state: 'not_observed', reason: 'not_configured', dataset: null, definitions: 'unknown', identity: { status: 'unavailable' } })
    expect(p.claims.filter((c) => c.status === 'unavailable')).toHaveLength(4)
    expect(p.claims.find((c) => c.claim === 'publisher_gate')?.status).toBe('source_inspected')
  })
  test('a malformed dataset version is flagged, and a different revision is not called identical', () => {
    const obs = { dataset_version: 'nonsense', source: 'synthetic', published_at: '2020-01-10T00:00:00Z', coverage_start: '2020-01-01', coverage_end: '2020-01-10', view_columns: {} }
    expect(publicationEvidence(snap, obs).identity.status).toBe('malformed')
    const other = publicationEvidence(snap, { ...obs, dataset_version: `synthetic-${'a'.repeat(64)}-${'b'.repeat(64)}` })
    expect(other.definitions).toBe('different')
    expect(other.claims.find((c) => c.claim === 'definitions_revision_correspondence')?.status).toBe('not_established')
  })
})

describe('validators reject what the contract forbids', () => {
  test('unknown and missing fields', async () => {
    const s = clone(await mock().getSummary()) as Record<string, unknown>
    expect(msg(() => parseSummary({ ...s, extra: 1 }))).toMatch(/unexpected field extra/)
    const { counts: _c, ...rest } = s; void _c
    expect(msg(() => parseSummary(rest))).toMatch(/missing field counts/)
  })
  test('counts that do not add up, and an observed publication without a dataset', async () => {
    const s = clone(await mock().getSummary()) as { counts: { objects: number }; publication: { dataset: unknown } }
    s.counts.objects += 1
    expect(msg(() => parseSummary(s))).toMatch(/do not add up/)
    const t = clone(await mock().getSummary()) as { publication: { dataset: unknown } }
    t.publication.dataset = null
    expect(msg(() => parseSummary(t))).toMatch(/disagree/)
  })
  test('a list answering another page, another filter, or too many items', async () => {
    const l = await mock().listObjects({ layer: 'gold' }, 1, 5)
    expect(msg(() => parseList(l, { filter: { layer: 'gold' }, page: 2, pageSize: 5 }))).toMatch(/different page/)
    expect(msg(() => parseList(l, { filter: { layer: 'silver' }, page: 1, pageSize: 5 }))).toMatch(/requested filter/)
    const wide = { ...(l as object), page_size: 3 }
    expect(msg(() => parseList(wide, { filter: { layer: 'gold' }, page: 1, pageSize: 3 }))).toMatch(/at most 3/)
  })
  test('a detail for another object, or an observed object without its observation', async () => {
    const d = await mock().getObject('reporting.v_daily_kpis')
    expect(msg(() => parseDetail(d, 'gold.daily_kpis'))).toMatch(/different object/)
    const bad = clone(d) as { publication: { dataset_version: unknown } }
    bad.publication.dataset_version = null
    expect(msg(() => parseDetail(bad, 'reporting.v_daily_kpis'))).toMatch(/lacks its observation/)
  })
  test('a lineage answering a different request, with hops outside the direction, or with edges that leave the nodes', async () => {
    const l = await mock().getLineage('gold.fct_orders', 'both', 1) as { nodes: { hops: number }[]; edges: { source: string }[] }
    expect(msg(() => parseLineage(l, { id: 'gold.fct_orders', direction: 'upstream', depth: 1 }))).toMatch(/different request/)
    expect(msg(() => parseLineage(l, { id: 'gold.fct_orders', direction: 'downstream', depth: 1 }))).toMatch(/different request/)
    const up = await mock().getLineage('gold.fct_orders', 'upstream', 1) as { nodes: { hops: number }[] }
    const away = clone(up); away.nodes.find((n) => n.hops < 0)!.hops = 1
    expect(msg(() => parseLineage(away, { id: 'gold.fct_orders', direction: 'upstream', depth: 1 }))).toMatch(/away from the requested direction/)
    const zero = clone(up); zero.nodes.find((n) => n.hops < 0)!.hops = 0
    expect(msg(() => parseLineage(zero, { id: 'gold.fct_orders', direction: 'upstream', depth: 1 }))).toMatch(/only the focus has 0 hops/)
    const loose = clone(l); loose.edges[0].source = 'gold.dim_date'; (loose.edges[0] as unknown as { id: string }).id = 'gold.dim_date->x'
    expect(msg(() => parseLineage(loose, { id: 'gold.fct_orders', direction: 'both', depth: 1 }))).toMatch(/id is not source->target|leaves the returned nodes/)
  })
  test('a bad response becomes BAD_RESPONSE, not a crash', async () => {
    const raw = { ...mock(), getSummary: async () => ({ nope: true }) }
    await expect(validatedCatalog(raw).getSummary()).rejects.toMatchObject({ code: 'BAD_RESPONSE' })
  })
})

describe('calendar dates and publication instants are strict', () => {
  const withDataset = async (patch: Record<string, string>) => {
    const s = clone(await mock().getSummary()) as { publication: { dataset: Record<string, string> } }
    Object.assign(s.publication.dataset, patch)
    return s
  }
  test.each([
    ['coverage_start', '2020-02-30'], ['coverage_start', '2020-1-1'], ['coverage_end', '2019-02-29'], ['coverage_end', '2020-01-10T00:00:00Z'], ['coverage_start', 'Jan 1 2020'],
  ])('rejects %s = %j, which Date.parse would have tolerated or rolled over', async (field, value) => {
    const s = await withDataset({ [field]: value })
    expect(msg(() => parseSummary(s))).toMatch(/calendar date/)
  })
  test.each([
    '2020-01-10', '2020-01-10T00:00:00', '2020-01-10 00:00:00Z', '2020-13-10T00:00:00Z', '2020-02-30T00:00:00Z', '2020-01-10T24:00:00Z',
    '2020-01-10T00:60:00Z', '2020-01-10T00:00:00+24:00', '2020-01-10T00:00:00.1234567Z', 'January 10, 2020 00:00:00 UTC', '2020',
  ])('rejects the publication time %j: it is not a timestamp with an explicit offset', async (value) => {
    const s = await withDataset({ published_at: value })
    expect(msg(() => parseSummary(s))).toMatch(/timestamp with a time zone/)
    const d = clone(await mock().getObject('reporting.v_daily_kpis')) as { publication: { published_at: string } }
    d.publication.published_at = value
    expect(msg(() => parseDetail(d, 'reporting.v_daily_kpis'))).toMatch(/timestamp with a time zone/)
  })
  test('accepts the forms the backend writes: Z, an offset, and up to six fractional digits', async () => {
    for (const v of ['2020-01-10T00:00:00Z', '2020-01-10T05:30:00.123456+05:30', '2020-02-29T23:59:59.5-08:00']) { const s = await withDataset({ published_at: v }); expect(() => parseSummary(s)).not.toThrow() }
  })
  test('instants compare to the microsecond, across equivalent offsets', () => {
    expect(instantMicros('2020-01-10T00:00:00Z')).toBe(instantMicros('2020-01-10T01:00:00+01:00'))
    expect(instantMicros('2020-01-10T00:00:00Z')).toBe(instantMicros('2020-01-09T18:30:00-05:30'))
    expect(instantMicros('2020-01-10T00:00:00.000001Z')).not.toBe(instantMicros('2020-01-10T00:00:00.000002Z')) // equal to Date.parse, which keeps milliseconds
    expect(instantMicros('2020-01-10T00:00:00.000001Z')).not.toBe(instantMicros('2020-01-10T00:00:00Z'))
    expect(instantMicros('2020-01-10T00:00:00.5Z')).toBe(instantMicros('2020-01-10T00:00:00.500000+00:00'))
    expect(instantMicros('2020-01-10T01:00:00.000001+01:00')).toBe(instantMicros('2020-01-10T00:00:00.000001Z'))
    expect(instantMicros('2020-02-30T00:00:00Z')).toBeUndefined()
  })
})

describe('what an object publication may carry in each state', () => {
  const detail = async (publication: Record<string, unknown>) => {
    const d = clone(await mock().getObject('reporting.v_daily_kpis')) as { publication: Record<string, unknown> }
    d.publication = publication
    return d
  }
  test('not_observed carries no column comparison; it may still name the dataset, as the backend does when only that view is missing', async () => {
    const d1 = await detail({ state: 'not_observed', columns_match: true, dataset_version: null, published_at: null })
    expect(msg(() => parseDetail(d1, 'reporting.v_daily_kpis'))).toMatch(/column comparison/)
    const d2 = await detail({ state: 'not_observed', columns_match: false, dataset_version: 'synthetic-x', published_at: '2020-01-10T00:00:00Z' })
    expect(msg(() => parseDetail(d2, 'reporting.v_daily_kpis'))).toMatch(/column comparison/)
    expect(() => parseDetail(clone({ ...d2, publication: { state: 'not_observed', columns_match: null, dataset_version: null, published_at: null } }), 'reporting.v_daily_kpis')).not.toThrow()
    expect(() => parseDetail(clone({ ...d2, publication: { state: 'not_observed', columns_match: null, dataset_version: 'synthetic-x', published_at: '2020-01-10T00:00:00Z' } }), 'reporting.v_daily_kpis')).not.toThrow()
  })
  test('not_observable carries nothing, and observed carries everything', async () => {
    const silver = clone(await mock().getObject('silver.orders')) as { publication: Record<string, unknown> }
    for (const [k, v] of [['columns_match', true], ['dataset_version', 'synthetic-x'], ['published_at', '2020-01-10T00:00:00Z']] as const) {
      const bad = clone(silver); bad.publication[k] = v
      expect(msg(() => parseDetail(bad, 'silver.orders'))).toMatch(/not observable object carries observation fields/)
    }
    for (const k of ['columns_match', 'dataset_version', 'published_at']) {
      const bad = await detail({ state: 'observed', columns_match: true, dataset_version: 'synthetic-x', published_at: '2020-01-10T00:00:00Z', [k]: null })
      expect(msg(() => parseDetail(bad, 'reporting.v_daily_kpis'))).toMatch(/lacks its observation/)
    }
  })
})

describe('the edge cap', () => {
  // 60 objects, every earlier one feeding every later one: 1770 edges among 60 nodes, so the node limit (200) is not what truncates.
  const dense = (): Snapshot => {
    const objects = Array.from({ length: 60 }, (_, i) => ({ id: `gold.o${i}`, name: `o${i}`, layer: 'gold', type: 'table' }))
    const edges = objects.flatMap((a, i) => objects.slice(i + 1).map((b) => ({ id: `${a.id}->${b.id}`, source: a.id, target: b.id, kind: 'transform', tier: 'declared', dependency: 'static', evidence: [], detail: null })))
    return { schema_version: 'x', catalog_version: 'a'.repeat(64), source_revision: 'b'.repeat(64), dataset: {}, objects, edges, unresolved: [], unavailable: [] } as unknown as Snapshot
  }
  test('more than 1000 edges among fewer than 200 nodes returns exactly 1000 edges and says truncated', () => {
    const l = project(dense(), 'gold.o0', 'downstream', 1)
    expect(l.nodes).toHaveLength(60)
    expect(l.edges).toHaveLength(1000)
    expect(l.truncated).toBe(true)
    const whole = project(dense(), null, 'both', 3)
    expect([whole.nodes.length, whole.edges.length, whole.truncated]).toEqual([60, 1000, true])
  })
  test('the capped answer is a valid lineage, and one edge over the cap is not', () => {
    const l = { catalog_version: 'a'.repeat(64), focus: 'gold.o0', direction: 'downstream', depth: 1, ...project(dense(), 'gold.o0', 'downstream', 1) }
    expect(() => parseLineage(l, { id: 'gold.o0', direction: 'downstream', depth: 1 })).not.toThrow()
    expect(msg(() => parseLineage({ ...l, edges: [...l.edges, { ...l.edges[0] }] }, { id: 'gold.o0', direction: 'downstream', depth: 1 }))).toMatch(/at most 1000/)
  })
})

describe('HTTP client and wiring', () => {
  test('builds the four contract URLs and omits absent filters', async () => {
    const f = vi.fn(() => res(200, {}))
    const c = createHttpCatalogApi('http://x:8000/', f as unknown as typeof fetch)
    await c.getSummary(); await c.listObjects({ layer: 'gold' }, 2, 50); await c.listObjects({}, 1, 100)
    await c.getObject('metric.gmv_brl'); await c.getLineage('gold.fct_orders', 'both', 1); await c.getLineage(null, 'both', 3)
    expect((f.mock.calls as unknown as string[][]).map((x) => x[0])).toEqual([
      'http://x:8000/api/v1/catalog', 'http://x:8000/api/v1/catalog/objects?layer=gold&page=2&page_size=50', 'http://x:8000/api/v1/catalog/objects?page=1&page_size=100',
      'http://x:8000/api/v1/catalog/objects/metric.gmv_brl', 'http://x:8000/api/v1/catalog/lineage?object_id=gold.fct_orders&direction=both&depth=1', 'http://x:8000/api/v1/catalog/lineage?direction=both&depth=3',
    ])
  })
  test('NOT_FOUND survives the error envelope instead of becoming INTERNAL_ERROR', async () => {
    const body = { error: { code: 'NOT_FOUND', message: 'No such catalog object.', request_id: 'r-9' } }
    const c = createHttpCatalogApi('http://x', (() => res(404, body)) as unknown as typeof fetch)
    await expect(c.getObject('gold.nope')).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND', requestId: 'r-9', unavailable: false })
  })
  test('METHOD_NOT_ALLOWED survives the envelope with its 405, and only with it', async () => {
    const body = (code: string) => ({ error: { code, message: 'Only GET is supported.', request_id: 'r-405' } })
    const err = (status: number, code: string) => createHttpCatalogApi('http://x', (() => res(status, body(code))) as unknown as typeof fetch).getSummary()
    await expect(err(405, 'METHOD_NOT_ALLOWED')).rejects.toMatchObject({ status: 405, code: 'METHOD_NOT_ALLOWED', requestId: 'r-405', unavailable: false })
    await expect(err(500, 'METHOD_NOT_ALLOWED')).rejects.toMatchObject({ code: 'INTERNAL_ERROR' })
    await expect(err(405, 'SOMETHING_ELSE')).rejects.toMatchObject({ code: 'INTERNAL_ERROR' })
  })
  test('both modes carry a Catalog client; mock mode reads ?scenario=', async () => {
    expect(createApi({}, '').catalog).toBeDefined()
    expect(createApi({ VITE_API_MODE: 'real', VITE_API_BASE_URL: 'http://localhost:1' }, '').catalog).toBeDefined()
    await expect(createApi({}, '?scenario=unavailable').catalog.getSummary()).rejects.toMatchObject({ code: 'DATA_UNAVAILABLE' })
  })
  test('the empty scenario is a valid catalog with no objects', async () => {
    const s = await api('empty').getSummary()
    expect(s.counts.objects).toBe(0)
    expect((await api('empty').listObjects({}, 1, 100)).items).toEqual([])
  })
})
