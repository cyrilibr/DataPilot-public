import { instantMicros, isDate } from '../lib/dates'
export { instantMicros }
import { ApiError } from './errors'
import {
  EDGE_KINDS, ID_MAX, LAYERS, LINEAGE_MAX_EDGES, LINEAGE_MAX_NODES, OBJECT_ID, OBJECT_TYPES, PAGE_MAX, PAGE_SIZE_MAX, TIERS,
  type CatalogApi, type CatalogEdge, type CatalogEvidence, type CatalogFilter, type CatalogLineage, type CatalogLineageNode, type CatalogObject,
  type CatalogObjectDetail, type CatalogObjectItem, type CatalogObjectList, type CatalogPublication, type CatalogSummary, type CatalogTransport, type Direction,
} from './catalog-types'

// Runtime validation of the four Catalog responses. The contract is `additionalProperties: false` everywhere, so unknown or
// missing fields are errors, not tolerated drift. A response is also bound to the request it answers (same id, filter, page,
// direction and depth), so a stale or mismatched answer can never be shown as the current one.
const bad = (what: string, why: string): never => {
  throw new ApiError(200, 'BAD_RESPONSE', `The API returned unexpected catalog data (${what}: ${why}). Try again, or contact support.`)
}
type Obj = Record<string, unknown>
const obj = (v: unknown, what: string): Obj => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : bad(what, 'expected an object'))
const arr = (v: unknown, what: string, max = Infinity): unknown[] => (Array.isArray(v) && v.length <= max ? v : bad(what, max === Infinity ? 'expected a list' : `expected a list of at most ${max}`))
const exact = (o: Obj, keys: string[], what: string) => {
  const extra = Object.keys(o).filter((k) => !keys.includes(k)), missing = keys.filter((k) => !(k in o))
  if (extra.length || missing.length) bad(what, extra.length ? `unexpected field ${extra[0]}` : `missing field ${missing[0]}`)
}
const str = (v: unknown, what: string, max = 4000) => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : bad(what, 'expected text'))
const nstr = (v: unknown, what: string) => (v === null ? null : str(v, what))
const bool = (v: unknown, what: string) => (typeof v === 'boolean' ? v : bad(what, 'expected true or false'))
const int = (v: unknown, what: string, lo = 0, hi = Number.MAX_SAFE_INTEGER) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= lo && v <= hi ? v : bad(what, `expected an integer from ${lo} to ${hi}`))
const digest = (v: unknown, what: string) => (typeof v === 'string' && /^[0-9a-f]{64}$/.test(v) ? v : bad(what, 'expected a 64-character lowercase hex digest'))
const oneOf = <T extends string>(set: readonly T[], v: unknown, what: string): T => (set.includes(v as T) ? (v as T) : bad(what, 'unknown value'))
const id = (v: unknown, what: string) => (typeof v === 'string' && v.length <= ID_MAX && OBJECT_ID.test(v) ? v : bad(what, 'not a catalog object id'))
const date = (v: unknown, what: string) => (typeof v === 'string' && isDate(v) ? v : bad(what, 'expected a calendar date, YYYY-MM-DD'))
const stamp = (v: unknown, what: string) => (instantMicros(v) !== undefined ? (v as string) : bad(what, 'expected a timestamp with a time zone'))
const strings = (v: unknown, what: string) => arr(v, what).map((x, i) => str(x, `${what}[${i}]`))
const record = (v: unknown, what: string, value: (x: unknown, w: string) => unknown) => {
  const o = obj(v, what)
  for (const [k, x] of Object.entries(o)) value(x, `${what}.${k}`)
  return o
}
const counts = (v: unknown, what: string) => record(v, what, (x, w) => int(x, w)) as Record<string, number>
const sum = (r: Record<string, number>) => Object.values(r).reduce((a, b) => a + b, 0)

function evidence(v: unknown, what: string): CatalogEvidence {
  const o = obj(v, what); exact(o, ['tier', 'kind', 'source'], what)
  oneOf(TIERS, o.tier, `${what}.tier`); str(o.kind, `${what}.kind`); str(o.source, `${what}.source`)
  return o as unknown as CatalogEvidence
}

function object(v: unknown, what: string): CatalogObject {
  const o = obj(v, what)
  exact(o, ['id', 'name', 'layer', 'type', 'description', 'grain', 'keys', 'columns', 'column_coverage', 'relationships', 'definition', 'serving_relation', 'published', 'observable', 'metric', 'evidence', 'unavailable'], what)
  id(o.id, `${what}.id`); str(o.name, `${what}.name`, 200); oneOf(LAYERS, o.layer, `${what}.layer`); oneOf(OBJECT_TYPES, o.type, `${what}.type`); nstr(o.description, `${what}.description`)
  if (o.grain !== null) { const g = obj(o.grain, `${what}.grain`); exact(g, ['text', 'tier', 'source'], `${what}.grain`); str(g.text, `${what}.grain.text`); oneOf(TIERS, g.tier, `${what}.grain.tier`); str(g.source, `${what}.grain.source`) }
  if (o.keys !== null) arr(o.keys, `${what}.keys`).forEach((k, i) => {
    const w = `${what}.keys[${i}]`, x = obj(k, w); exact(x, ['columns', 'kind', 'tier', 'source'], w)
    strings(x.columns, `${w}.columns`); oneOf(['primary_key_constraint', 'tested_unique', 'logical'], x.kind, `${w}.kind`); oneOf(TIERS, x.tier, `${w}.tier`); str(x.source, `${w}.source`)
  })
  if (o.columns !== null) arr(o.columns, `${what}.columns`).forEach((c, i) => {
    const w = `${what}.columns[${i}]`, x = obj(c, w); exact(x, ['name', 'data_type', 'tests', 'in_approved_projection'], w)
    str(x.name, `${w}.name`, 200); nstr(x.data_type, `${w}.data_type`); strings(x.tests, `${w}.tests`)
    if (x.in_approved_projection !== null) bool(x.in_approved_projection, `${w}.in_approved_projection`)
  })
  oneOf(['complete', 'tested_columns_only', 'unavailable'], o.column_coverage, `${what}.column_coverage`)
  arr(o.relationships, `${what}.relationships`).forEach((r, i) => {
    const w = `${what}.relationships[${i}]`, x = obj(r, w); exact(x, ['column', 'references', 'references_column', 'tier', 'source'], w)
    for (const k of ['column', 'references', 'references_column', 'source']) str(x[k], `${w}.${k}`)
    oneOf(TIERS, x.tier, `${w}.tier`)
  })
  if (o.definition !== null) { const d = obj(o.definition, `${what}.definition`); exact(d, ['path', 'sha256'], `${what}.definition`); str(d.path, `${what}.definition.path`); digest(d.sha256, `${what}.definition.sha256`) }
  nstr(o.serving_relation, `${what}.serving_relation`)
  if (o.published !== null) bool(o.published, `${what}.published`)
  bool(o.observable, `${what}.observable`)
  if (o.metric !== null) {
    const w = `${what}.metric`, m = obj(o.metric, w)
    exact(m, ['metric', 'label', 'unit', 'definition', 'documented_formula', 'multiplier', 'divisor', 'inputs', 'grain', 'null_handling', 'rounding', 'api_operations', 'implemented_in', 'notes'], w)
    for (const k of ['metric', 'unit', 'definition', 'grain', 'null_handling', 'rounding', 'implemented_in']) str(m[k], `${w}.${k}`)
    nstr(m.label, `${w}.label`); nstr(m.documented_formula, `${w}.documented_formula`); int(m.multiplier, `${w}.multiplier`, 1); int(m.divisor, `${w}.divisor`, 1)
    arr(m.inputs, `${w}.inputs`).forEach((x, i) => {
      const p = `${w}.inputs[${i}]`, n = obj(x, p); exact(n, ['column', 'view', 'role', 'shape'], p)
      str(n.column, `${p}.column`); str(n.view, `${p}.view`); oneOf(['numerator', 'denominator'], n.role, `${p}.role`); oneOf(['kpi', 'category'], n.shape, `${p}.shape`)
    })
    strings(m.api_operations, `${w}.api_operations`); strings(m.notes, `${w}.notes`)
  }
  arr(o.evidence, `${what}.evidence`).forEach((e, i) => evidence(e, `${what}.evidence[${i}]`))
  arr(o.unavailable, `${what}.unavailable`).forEach((x, i) => str(x, `${what}.unavailable[${i}]`))
  return o as unknown as CatalogObject
}

function publication(v: unknown, what: string): CatalogPublication {
  const o = obj(v, what); exact(o, ['state', 'reason', 'dataset', 'identity', 'checkout_revision', 'definitions', 'views', 'claims'], what)
  oneOf(['observed', 'not_observed'], o.state, `${what}.state`)
  if (o.reason !== null) oneOf(['not_configured', 'observation_failed'], o.reason, `${what}.reason`)
  // Observed publications carry a dataset and no reason; unobserved ones carry a reason and no dataset.
  if (o.state === 'observed' ? o.reason !== null || o.dataset === null : o.reason === null || o.dataset !== null) bad(what, 'state, reason and dataset disagree')
  if (o.dataset !== null) {
    const d = obj(o.dataset, `${what}.dataset`); exact(d, ['dataset_version', 'source', 'published_at', 'coverage_start', 'coverage_end'], `${what}.dataset`)
    str(d.dataset_version, `${what}.dataset.dataset_version`); str(d.source, `${what}.dataset.source`); stamp(d.published_at, `${what}.dataset.published_at`)
    date(d.coverage_start, `${what}.dataset.coverage_start`); date(d.coverage_end, `${what}.dataset.coverage_end`)
  }
  const i = obj(o.identity, `${what}.identity`); exact(i, ['status', 'archive_sha256', 'published_revision'], `${what}.identity`)
  oneOf(['recognized', 'malformed', 'source_mismatch', 'unavailable'], i.status, `${what}.identity.status`)
  if (i.archive_sha256 !== null) digest(i.archive_sha256, `${what}.identity.archive_sha256`)
  if (i.published_revision !== null) digest(i.published_revision, `${what}.identity.published_revision`)
  digest(o.checkout_revision, `${what}.checkout_revision`); oneOf(['identical', 'different', 'unknown'], o.definitions, `${what}.definitions`)
  arr(o.views, `${what}.views`).forEach((x, n) => { const w = `${what}.views[${n}]`, p = obj(x, w); exact(p, ['object_id', 'state', 'columns_match'], w); id(p.object_id, `${w}.object_id`); oneOf(['observed'], p.state, `${w}.state`); bool(p.columns_match, `${w}.columns_match`) })
  arr(o.claims, `${what}.claims`).forEach((x, n) => { const w = `${what}.claims[${n}]`, p = obj(x, w); exact(p, ['claim', 'status', 'basis'], w); str(p.claim, `${w}.claim`); oneOf(['observed', 'verified', 'not_established', 'source_inspected', 'unavailable'], p.status, `${w}.status`); str(p.basis, `${w}.basis`) })
  return o as unknown as CatalogPublication
}

export function parseSummary(v: unknown): CatalogSummary {
  const o = obj(v, 'summary'); exact(o, ['schema_version', 'catalog_version', 'source_revision', 'dataset', 'counts', 'evidence_tiers', 'unavailable', 'publication'], 'summary')
  str(o.schema_version, 'summary.schema_version', 64); digest(o.catalog_version, 'summary.catalog_version'); digest(o.source_revision, 'summary.source_revision')
  record(o.dataset, 'summary.dataset', (x, w) => str(x, w)); record(o.evidence_tiers, 'summary.evidence_tiers', (x, w) => str(x, w))
  const c = obj(o.counts, 'summary.counts'); exact(c, ['objects', 'edges', 'unresolved', 'by_layer', 'by_type', 'edges_by_kind', 'edges_by_tier'], 'summary.counts')
  int(c.objects, 'summary.counts.objects'); int(c.edges, 'summary.counts.edges'); int(c.unresolved, 'summary.counts.unresolved')
  const byLayer = counts(c.by_layer, 'summary.counts.by_layer'), byType = counts(c.by_type, 'summary.counts.by_type'), byKind = counts(c.edges_by_kind, 'summary.counts.edges_by_kind'), byTier = counts(c.edges_by_tier, 'summary.counts.edges_by_tier')
  if (sum(byLayer) !== c.objects || sum(byType) !== c.objects) bad('summary.counts', 'object counts do not add up')
  if (sum(byKind) !== c.edges || sum(byTier) !== c.edges) bad('summary.counts', 'edge counts do not add up')
  arr(o.unavailable, 'summary.unavailable').forEach((x, i) => { const w = `summary.unavailable[${i}]`, p = obj(x, w); exact(p, ['facet', 'reason'], w); str(p.facet, `${w}.facet`); str(p.reason, `${w}.reason`) })
  publication(o.publication, 'summary.publication')
  return o as unknown as CatalogSummary
}

function item(v: unknown, what: string): CatalogObjectItem {
  const o = obj(v, what); exact(o, ['id', 'name', 'layer', 'type', 'description'], what)
  id(o.id, `${what}.id`); str(o.name, `${what}.name`, 200); oneOf(LAYERS, o.layer, `${what}.layer`); oneOf(OBJECT_TYPES, o.type, `${what}.type`); nstr(o.description, `${what}.description`)
  return o as unknown as CatalogObjectItem
}

export function parseList(v: unknown, ask: { filter: CatalogFilter; page: number; pageSize: number }): CatalogObjectList {
  const o = obj(v, 'objects'); exact(o, ['catalog_version', 'page', 'page_size', 'total_items', 'items'], 'objects')
  digest(o.catalog_version, 'objects.catalog_version'); int(o.page, 'objects.page', 1, PAGE_MAX); int(o.page_size, 'objects.page_size', 1, PAGE_SIZE_MAX); int(o.total_items, 'objects.total_items')
  if (o.page !== ask.page || o.page_size !== ask.pageSize) bad('objects', 'answers a different page than requested')
  const items = arr(o.items, 'objects.items', ask.pageSize).map((x, i) => item(x, `objects.items[${i}]`))
  if ((o.total_items as number) < items.length) bad('objects', 'total_items is smaller than the page')
  if (items.some((x) => (ask.filter.layer && x.layer !== ask.filter.layer) || (ask.filter.type && x.type !== ask.filter.type))) bad('objects', 'an item does not match the requested filter')
  if (new Set(items.map((x) => x.id)).size !== items.length) bad('objects', 'duplicate ids')
  return o as unknown as CatalogObjectList
}

export function parseDetail(v: unknown, objectId: string): CatalogObjectDetail {
  const o = obj(v, 'object'); exact(o, ['catalog_version', 'object', 'upstream', 'downstream', 'publication'], 'object')
  digest(o.catalog_version, 'object.catalog_version'); const found = object(o.object, 'object.object')
  if (found.id !== objectId) bad('object', 'answers a different object than requested')
  const ids = (x: unknown, w: string) => { const a = arr(x, w).map((y, i) => id(y, `${w}[${i}]`)); if (new Set(a).size !== a.length || a.includes(objectId)) bad(w, 'duplicate or self reference'); return a }
  ids(o.upstream, 'object.upstream'); ids(o.downstream, 'object.downstream')
  const p = obj(o.publication, 'object.publication'); exact(p, ['state', 'columns_match', 'dataset_version', 'published_at'], 'object.publication')
  oneOf(['observed', 'not_observed', 'not_observable'], p.state, 'object.publication.state')
  if (p.columns_match !== null) bool(p.columns_match, 'object.publication.columns_match')
  nstr(p.dataset_version, 'object.publication.dataset_version'); if (p.published_at !== null) stamp(p.published_at, 'object.publication.published_at')
  if ((p.state === 'not_observable') !== !found.observable) bad('object.publication', 'state disagrees with the object being observable')
  if (p.state === 'not_observed' && p.columns_match !== null) bad('object.publication', 'a not observed object carries a column comparison')
  if (p.state === 'not_observable' && (p.columns_match !== null || p.dataset_version !== null || p.published_at !== null)) bad('object.publication', 'a not observable object carries observation fields')
  if (p.state === 'observed' && (p.columns_match === null || p.dataset_version === null || p.published_at === null)) bad('object.publication', 'an observed object lacks its observation')
  return o as unknown as CatalogObjectDetail
}

function edge(v: unknown, what: string): CatalogEdge {
  const o = obj(v, what); exact(o, ['id', 'source', 'target', 'kind', 'tier', 'dependency', 'evidence', 'detail'], what)
  id(o.source, `${what}.source`); id(o.target, `${what}.target`); oneOf(EDGE_KINDS, o.kind, `${what}.kind`); oneOf(TIERS, o.tier, `${what}.tier`); oneOf(['static', 'conditional'], o.dependency, `${what}.dependency`)
  if (o.id !== `${o.source}->${o.target}`) bad(what, 'id is not source->target')
  arr(o.evidence, `${what}.evidence`).forEach((e, i) => evidence(e, `${what}.evidence[${i}]`)); nstr(o.detail, `${what}.detail`)
  return o as unknown as CatalogEdge
}

export function parseLineage(v: unknown, ask: { id: string; direction: Direction; depth: number }): CatalogLineage {
  const o = obj(v, 'lineage'); exact(o, ['catalog_version', 'focus', 'direction', 'depth', 'truncated', 'nodes', 'edges', 'unresolved'], 'lineage')
  digest(o.catalog_version, 'lineage.catalog_version'); bool(o.truncated, 'lineage.truncated')
  if (o.focus !== ask.id || o.direction !== ask.direction || o.depth !== ask.depth) bad('lineage', 'answers a different request than asked')
  const nodes = arr(o.nodes, 'lineage.nodes', LINEAGE_MAX_NODES).map((x, i): CatalogLineageNode => {
    const w = `lineage.nodes[${i}]`, n = obj(x, w); exact(n, ['id', 'name', 'layer', 'type', 'hops'], w)
    id(n.id, `${w}.id`); str(n.name, `${w}.name`, 200); oneOf(LAYERS, n.layer, `${w}.layer`); oneOf(OBJECT_TYPES, n.type, `${w}.type`)
    const h = int(n.hops, `${w}.hops`, -ask.depth, ask.depth)
    if ((ask.direction === 'upstream' && h > 0) || (ask.direction === 'downstream' && h < 0)) bad(w, 'hops point away from the requested direction')
    if ((n.id === ask.id) !== (h === 0)) bad(w, 'only the focus has 0 hops')
    return n as unknown as CatalogLineageNode
  })
  const ids = new Set(nodes.map((n) => n.id))
  if (ids.size !== nodes.length || !ids.has(ask.id)) bad('lineage.nodes', 'duplicate ids, or the focus is missing')
  const edges = arr(o.edges, 'lineage.edges', LINEAGE_MAX_EDGES).map((e, i) => edge(e, `lineage.edges[${i}]`))
  if (new Set(edges.map((e) => e.id)).size !== edges.length) bad('lineage.edges', 'duplicate ids')
  if (edges.some((e) => !ids.has(e.source) || !ids.has(e.target))) bad('lineage.edges', 'an edge leaves the returned nodes')
  arr(o.unresolved, 'lineage.unresolved').forEach((x, i) => {
    const w = `lineage.unresolved[${i}]`, p = obj(x, w); exact(p, ['object_id', 'expression', 'reason', 'source'], w)
    id(p.object_id, `${w}.object_id`); str(p.expression, `${w}.expression`); str(p.reason, `${w}.reason`); str(p.source, `${w}.source`)
    if (!ids.has(p.object_id as string)) bad(w, 'names an object outside the returned nodes')
  })
  return o as unknown as CatalogLineage
}

/** Wraps a raw transport so every response is checked, and bound to its request, before it reaches state. */
export function validatedCatalog(raw: CatalogTransport): CatalogApi {
  return {
    getSummary: async (s) => parseSummary(await raw.getSummary(s)),
    listObjects: async (filter, page, pageSize, s) => parseList(await raw.listObjects(filter, page, pageSize, s), { filter, page, pageSize }),
    getObject: async (objectId, s) => parseDetail(await raw.getObject(objectId, s), objectId),
    getLineage: async (objectId, direction, depth, s) => parseLineage(await raw.getLineage(objectId, direction, depth, s), { id: objectId, direction, depth }),
  }
}
