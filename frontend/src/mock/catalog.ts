import { ApiError } from '../api/errors'
import {
  ID_MAX, LINEAGE_MAX_EDGES, LINEAGE_MAX_NODES, OBJECT_ID, PAGE_MAX, PAGE_SIZE_MAX,
  type CatalogEdge, type CatalogFilter, type CatalogObject, type CatalogPublication, type CatalogTransport, type CatalogUnavailable, type CatalogUnresolved, type Direction,
} from '../api/catalog-types'

// FIXTURE. This is the real DP-06A catalog artifact, generated offline from the backend source tree, then projected into the four
// response shapes by a port of the backend's own query functions (backend/catalog.py: adjacent, lineage, identity,
// publication_evidence; backend/catalog_http.py: the four handlers). The catalog content is not invented.
// The publication evidence is NOT an observation: no warehouse was read. It is a stand-in observation of a synthetic publication.
export const CATALOG_FIXTURE = {
  source_commit: '3d887cb25f95a405bb80ef2571a7cb27adc37a26',
  source_tree: 'd07b0c6d5585696b2243e3ad311a58c07434a6e1',
  generated_with: 'python -m backend.catalog_build --out catalog.json (Python 3.12.10; pydantic 2.14.4, pydantic_core 2.50.5, PyYAML 6.0.4, as pinned at that commit)',
  catalog_version: 'a86acaebb99fa200c3de3f2b2428182d6bc965f0ebd190f30c3569fae6b1ec7c',
  snapshot_sha256: 'f66e90e1d27d35cf4098714123a0c8dc1d09e417c53cf3231287d9fd64e803e2',
  objects: 50,
  edges: 79,
  // Not run: the optional cross-check against a dbt manifest.json (`--manifest`, from an offline `dbt parse`).
  manifest_cross_check: 'skipped',
} as const

export interface Snapshot {
  schema_version: string; catalog_version: string; source_revision: string; dataset: Record<string, string>
  objects: CatalogObject[]; edges: CatalogEdge[]; unresolved: CatalogUnresolved[]; unavailable: CatalogUnavailable[]
}
// Loaded on first use, so the 84 kB catalog is its own chunk and never part of the app's entry. Tests may import './catalog.snapshot.json' directly.
export const loadSnapshot = async () => (await import('./catalog.snapshot.json')).default as unknown as Snapshot

// Objects whose column names the API role may read (backend OBSERVABLE).
const OBSERVABLE = ['reporting.v_dataset', 'reporting.v_daily_kpis', 'reporting.v_daily_category_sales']

const TIERS = {
  documented: 'Stated in repository documentation only.',
  declared: 'Declared by a dbt reference, schema.yml, DDL or approved contract.',
  source_inspected: 'Established by inspecting SQL or code; not proof of execution.',
  observed: 'Seen in the published warehouse by an authorized read-only observation; says nothing about execution.',
  verified: 'Correspondence between hashed definition bytes and the revision recorded in a dataset version. Never used for execution.',
}
const EXECUTION_BASIS = 'No retained, validated execution evidence (dbt run results) is associated with this publication. A matching revision, a version string or source inspection does not establish it.'
const GATE_BASIS = 'warehouse/gold.py replace_snapshot requires every model built and the required tests passed before the release row is written. This is source inspection of the checkout; it applies to a publication only if that code produced it, which is not established here.'

interface Observation { dataset_version: string; source: string; published_at: string; coverage_start: string; coverage_end: string; view_columns: Record<string, string[]> }

/** Port of backend `identity`. */
function identity(o: Observation): ['recognized' | 'malformed' | 'source_mismatch', string | null, string | null] {
  if (o.source !== 'olist' && o.source !== 'synthetic') return ['malformed', null, null]
  const m = /^(olist|synthetic)-([0-9a-f]{64})-([0-9a-f]{64})$/.exec(o.dataset_version)
  if (!m) return ['malformed', null, null]
  if (m[1] !== o.source) return ['source_mismatch', null, null]
  return ['recognized', m[2], m[3]]
}

/** Port of backend `publication_evidence`, claim by claim. Observed is not verified; nothing here claims execution. */
export function publicationEvidence(cat: Snapshot, obs: Observation | null): CatalogPublication {
  const claims: CatalogPublication['claims'] = []
  const claim = (name: string, status: CatalogPublication['claims'][number]['status'], basis: string) => claims.push({ claim: name, status, basis })
  if (!obs) {
    for (const n of ['dataset_identity', 'identity_consistency', 'definitions_revision_correspondence', 'reporting_view_columns']) claim(n, 'unavailable', 'No observation source is configured.')
    claim('transformation_execution', 'not_established', EXECUTION_BASIS); claim('publisher_gate', 'source_inspected', GATE_BASIS)
    return { state: 'not_observed', reason: 'not_configured', dataset: null, identity: { status: 'unavailable', archive_sha256: null, published_revision: null }, checkout_revision: cat.source_revision, definitions: 'unknown', views: [], claims }
  }
  const [status, archive, published] = identity(obs)
  claim('dataset_identity', 'observed', 'Read from the approved reporting view gold.v_dataset.')
  claim('identity_consistency', status === 'recognized' ? 'observed' : 'not_established', {
    recognized: 'The version prefix equals the observed source and has the <source>-<archive>-<revision> form.',
    malformed: 'The version or source is not of the form <source>-<archive sha256>-<revision sha256>.',
    source_mismatch: 'The version prefix names a different source than the observed source.',
  }[status])
  const relation = status !== 'recognized' ? 'unknown' : published === cat.source_revision ? 'identical' : 'different'
  claim('definitions_revision_correspondence', { identical: 'verified', different: 'not_established', unknown: 'unavailable' }[relation] as 'verified', {
    identical: 'The revision recorded in the dataset version equals the normalized revision of the catalog source files. This corresponds hashed definition bytes to the recorded revision only.',
    different: 'The recorded revision differs from the catalog source revision; the catalog definitions cannot be associated with this publication.',
    unknown: 'No consistent revision is available to compare.',
  }[relation])
  const views = Object.entries(obs.view_columns).sort(([a], [b]) => (a < b ? -1 : 1)).map(([object_id, observed]) => {
    const found = cat.objects.find((o) => o.id === object_id)
    return { object_id, state: 'observed' as const, columns_match: !!found?.columns && observed.length === found.columns.length && observed.every((n, i) => n === found.columns![i].name) }
  })
  if (views.length) {
    const badViews = views.filter((v) => !v.columns_match).map((v) => v.object_id)
    claim('reporting_view_columns', 'observed', `${views.length - badViews.length} of ${views.length} observed views match the declared columns${badViews.length ? `; mismatch: ${badViews.join(', ')}.` : '.'}`)
  } else claim('reporting_view_columns', 'unavailable', 'No view columns were observed.')
  claim('transformation_execution', 'not_established', EXECUTION_BASIS); claim('publisher_gate', 'source_inspected', GATE_BASIS)
  return {
    state: 'observed', reason: null,
    dataset: { dataset_version: obs.dataset_version, source: obs.source, published_at: obs.published_at, coverage_start: obs.coverage_start, coverage_end: obs.coverage_end },
    identity: { status: status === 'recognized' ? 'recognized' : status, archive_sha256: archive, published_revision: published }, checkout_revision: cat.source_revision, definitions: relation, views, claims,
  }
}

/** The stand-in observation: a synthetic publication of this exact revision. Not read from any warehouse. */
const observationFor = (cat: Snapshot): Observation => ({
  dataset_version: `synthetic-${'a'.repeat(64)}-${cat.source_revision}`, source: 'synthetic', published_at: '2020-01-10T00:00:00Z', coverage_start: '2020-01-01', coverage_end: '2020-01-10',
  view_columns: Object.fromEntries(OBSERVABLE.flatMap((id) => { const o = cat.objects.find((x) => x.id === id); return o?.columns ? [[id, o.columns.map((c) => c.name)]] : [] })),
})

/** Port of backend `adjacent`: immediate neighbours, sorted. */
export const adjacent = (cat: Snapshot, id: string): [string[], string[]] => [
  cat.edges.filter((e) => e.target === id).map((e) => e.source).sort(), cat.edges.filter((e) => e.source === id).map((e) => e.target).sort(),
]

/**
 * Port of backend `lineage`: a bounded breadth-first subgraph. hops < 0 upstream, > 0 downstream, whole graph when no focus.
 * The nearest nodes are kept (ties by id) up to `limit`; `truncated` is true when nodes or edges were dropped, and the number dropped is not reported.
 */
export function lineage(cat: Snapshot, focus: string | null, direction: Direction, depth: number, limit = LINEAGE_MAX_NODES) {
  if (focus !== null && !cat.objects.some((o) => o.id === focus)) throw new Error(focus)
  const cap = Math.min(limit, LINEAGE_MAX_NODES)
  const hops = new Map<string, number | null>()
  if (focus === null) cat.objects.forEach((o) => hops.set(o.id, null))
  else {
    hops.set(focus, 0)
    for (const [sign, forward] of [[-1, direction !== 'downstream'], [1, direction !== 'upstream']] as const) {
      if (!forward) continue
      let frontier = new Set([focus])
      for (let step = 1; step <= depth; step++) {
        frontier = new Set(cat.edges.filter((e) => frontier.has(sign < 0 ? e.target : e.source)).map((e) => (sign < 0 ? e.source : e.target)))
        for (const n of [...frontier].sort()) if (!hops.has(n)) hops.set(n, sign * step)
      }
    }
  }
  const keep = new Set([...hops.keys()].sort((a, b) => Math.abs(hops.get(a) ?? 0) - Math.abs(hops.get(b) ?? 0) || (a < b ? -1 : a > b ? 1 : 0)).slice(0, cap))
  let truncated = hops.size > keep.size
  const nodes = cat.objects.filter((o) => keep.has(o.id)).map((o) => ({ id: o.id, name: o.name, layer: o.layer, type: o.type, hops: hops.get(o.id)! }))
  const eligible = cat.edges.filter((e) => keep.has(e.source) && keep.has(e.target))
  const edges = eligible.slice(0, LINEAGE_MAX_EDGES)
  truncated = truncated || eligible.length > edges.length
  return { truncated, nodes, edges, unresolved: cat.unresolved.filter((u) => keep.has(u.object_id)) }
}

const count = (values: string[]) => Object.fromEntries([...new Set(values)].sort().map((k) => [k, values.filter((v) => v === k).length]))

export type CatalogScenario = 'error' | 'unavailable' | 'empty' | 'slow' | 'truncated' | 'unresolved'
const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'))
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')) })
  })
const rid = 'demo-request-01'
const invalid = () => new ApiError(422, 'VALIDATION_ERROR', 'Check path and query parameters.', rid)

/**
 * The fixture API. Scenarios: `error`, `unavailable`, `slow` fail or delay every call; `empty` is a catalog with no objects;
 * `truncated` caps a lineage answer at 6 nodes through the real truncation rule; `unresolved` adds two SYNTHETIC unresolved
 * dependencies (the real artifact has none) so the state can be seen. Unknown ids answer 404 NOT_FOUND like the server.
 */
export function createMockCatalogApi(scenario?: CatalogScenario, opts: { latency?: number } = {}): CatalogTransport {
  const latency = scenario === 'slow' ? 2500 : (opts.latency ?? 280)
  const scenarioOf = (base: Snapshot): Snapshot => scenario === 'empty' ? { ...base, objects: [], edges: [], unresolved: [] }
    : scenario === 'unresolved' ? { ...base, unresolved: [
      { object_id: 'silver.orders', expression: "ref(var('orders_model'))", reason: 'Dynamic ref argument is not a literal.', source: 'synthetic fixture scenario, not from the repository' },
      { object_id: 'gold.fct_orders', expression: "{{ run_query(...) }}", reason: 'Calls to run_query are not inspected.', source: 'synthetic fixture scenario, not from the repository' },
    ] } : base
  let loaded: Promise<Snapshot> | undefined
  const snapshot = () => (loaded ??= loadSnapshot().then((b) => scenarioOf(structuredClone(b))))
  const limit = scenario === 'truncated' ? 6 : LINEAGE_MAX_NODES
  const guard = async (signal?: AbortSignal) => {
    await wait(latency, signal)
    if (scenario === 'unavailable') throw new ApiError(503, 'DATA_UNAVAILABLE', 'Catalog metadata is temporarily unavailable.', rid)
    if (scenario === 'error') throw new ApiError(500, 'INTERNAL_ERROR', 'An unexpected error occurred.', rid)
  }
  const missing = () => new ApiError(404, 'NOT_FOUND', 'No such catalog object.', rid)
  return {
    async getSummary(s) {
      await guard(s)
      const cat = await snapshot()
      return structuredClone({
        schema_version: cat.schema_version, catalog_version: cat.catalog_version, source_revision: cat.source_revision, dataset: cat.dataset,
        counts: { objects: cat.objects.length, edges: cat.edges.length, unresolved: cat.unresolved.length, by_layer: count(cat.objects.map((o) => o.layer)), by_type: count(cat.objects.map((o) => o.type)), edges_by_kind: count(cat.edges.map((e) => e.kind)), edges_by_tier: count(cat.edges.map((e) => e.tier)) },
        evidence_tiers: TIERS, unavailable: cat.unavailable, publication: publicationEvidence(cat, observationFor(cat)),
      })
    },
    async listObjects(f: CatalogFilter, page, pageSize, s) {
      await guard(s)
      const cat = await snapshot()
      if (!Number.isInteger(page) || page < 1 || page > PAGE_MAX || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > PAGE_SIZE_MAX) throw invalid()
      const rows = cat.objects.filter((o) => (!f.layer || o.layer === f.layer) && (!f.type || o.type === f.type))
      const start = (page - 1) * pageSize
      return structuredClone({ catalog_version: cat.catalog_version, page, page_size: pageSize, total_items: rows.length, items: rows.slice(start, start + pageSize).map(({ id, name, layer, type, description }) => ({ id, name, layer, type, description })) })
    },
    async getObject(id, s) {
      await guard(s)
      const cat = await snapshot()
      if (id.length > ID_MAX || !OBJECT_ID.test(id)) throw invalid()
      const found = cat.objects.find((o) => o.id === id)
      if (!found) throw missing()
      const [upstream, downstream] = adjacent(cat, id)
      let publication = { state: 'not_observable', columns_match: null as boolean | null, dataset_version: null as string | null, published_at: null as string | null }
      if (found.observable) {
        const seen = publicationEvidence(cat, observationFor(cat)), view = seen.views.find((v) => v.object_id === id)
        publication = { state: view ? 'observed' : 'not_observed', columns_match: view ? view.columns_match : null, dataset_version: seen.dataset?.dataset_version ?? null, published_at: seen.dataset?.published_at ?? null }
      }
      return structuredClone({ catalog_version: cat.catalog_version, object: found, upstream, downstream, publication })
    },
    async getLineage(id, direction, depth, s) {
      await guard(s)
      const cat = await snapshot()
      if ((id !== null && (id.length > ID_MAX || !OBJECT_ID.test(id))) || !Number.isInteger(depth) || depth < 1 || depth > 10) throw invalid()
      if (id !== null && !cat.objects.some((o) => o.id === id)) throw missing()
      return structuredClone({ catalog_version: cat.catalog_version, focus: id, direction, depth, ...lineage(cat, id, direction, depth, limit) })
    },
  }
}
