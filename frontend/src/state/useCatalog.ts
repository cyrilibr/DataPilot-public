import { useCallback, useEffect, useMemo, useState } from 'react'
import { ApiError } from '../api/errors'
import { instantMicros } from '../api/catalog-validate'
import { LAYERS, OBJECT_ID, OBJECT_TYPES, PAGE_SIZE_MAX, type CatalogApi, type CatalogFilter, type CatalogLineage, type CatalogObjectDetail, type CatalogObjectItem, type CatalogSummary, type Layer, type ObjectType } from '../api/catalog-types'
import { useResource } from './useResource'

export interface CatalogScope { layer?: Layer; type?: ObjectType; q: string; object?: string }
export const SEARCH_MAX = 80
export const EMPTY_SCOPE: CatalogScope = { q: '' }

/**
 * Reads the selection from `#catalog?layer=&type=&q=&object=`. Only known values are accepted: an unknown, repeated or
 * malformed parameter falls back to its default, as in the Lab. The object id is checked against the contract's pattern.
 */
export function parseCatalogScope(hash: string): CatalogScope {
  const q = new URLSearchParams(hash.split('?')[1] ?? '')
  const one = (k: string) => { const v = q.getAll(k); return v.length === 1 ? v[0] : undefined }
  const object = one('object'), text = one('q')?.trim() ?? ''
  return {
    layer: LAYERS.find((l) => l === one('layer')), type: OBJECT_TYPES.find((t) => t === one('type')),
    q: text.length <= SEARCH_MAX ? text : '', object: object !== undefined && object.length <= 100 && OBJECT_ID.test(object) ? object : undefined,
  }
}

export function catalogHash(s: CatalogScope): string {
  const q = new URLSearchParams()
  if (s.layer) q.set('layer', s.layer)
  if (s.type) q.set('type', s.type)
  if (s.q.trim()) q.set('q', s.q.trim())
  if (s.object) q.set('object', s.object)
  const query = q.toString()
  return `#catalog${query ? `?${query}` : ''}`
}

/** Pages of 100: 1000 objects at most. A catalog larger than that is loaded partly, and says so. shortcut: no incremental paging UI, add one if a catalog outgrows this. */
export const MAX_LOAD_PAGES = 10
export interface LoadedObjects { version: string; items: CatalogObjectItem[]; total: number }

const changed = () => new ApiError(0, 'SNAPSHOT_CHANGED', 'The catalog changed while its objects were loading. Try again.')

/** Loads every page of the filtered list (up to MAX_LOAD_PAGES), all from one catalog version. */
export async function loadObjects(api: CatalogApi, filter: CatalogFilter, signal: AbortSignal): Promise<LoadedObjects> {
  const first = await api.listObjects(filter, 1, PAGE_SIZE_MAX, signal)
  const items = [...first.items]
  const pages = Math.min(MAX_LOAD_PAGES, Math.ceil(first.total_items / PAGE_SIZE_MAX))
  for (let page = 2; page <= pages; page++) {
    const next = await api.listObjects(filter, page, PAGE_SIZE_MAX, signal)
    if (next.catalog_version !== first.catalog_version || next.total_items !== first.total_items) throw changed()
    items.push(...next.items)
  }
  if (new Set(items.map((i) => i.id)).size !== items.length) throw changed()
  return { version: first.catalog_version, items, total: first.total_items }
}

/** Client-side search over the loaded objects: every word must appear in the id, name or description. The API has no text search. */
export function searchObjects(items: CatalogObjectItem[], q: string): CatalogObjectItem[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return items
  return items.filter((o) => { const hay = `${o.id} ${o.name} ${o.description ?? ''}`.toLowerCase(); return words.every((w) => hay.includes(w)) })
}

export type Consistency =
  | { kind: 'consistent' }
  | { kind: 'mismatch'; upstream: { onlyDetail: string[]; onlyLineage: string[] }; downstream: { onlyDetail: string[]; onlyLineage: string[] } }
  | { kind: 'not_comparable'; reason: string }

const diff = (a: string[], b: string[]) => ({ onlyDetail: a.filter((x) => !b.includes(x)), onlyLineage: b.filter((x) => !a.includes(x)) })

/**
 * Compares the detail's neighbour lists with the one-hop lineage. Only when both describe the same catalog version, the same object,
 * both directions at depth 1, and the lineage is complete (not truncated): otherwise a difference proves nothing and none is reported.
 */
export function compareNeighbours(detail: CatalogObjectDetail, lineage: CatalogLineage): Consistency {
  const no = (reason: string): Consistency => ({ kind: 'not_comparable', reason })
  if (detail.catalog_version !== lineage.catalog_version) return no('The two responses come from different catalog versions.')
  if (lineage.focus !== detail.object.id) return no('The lineage answers for a different object.')
  if (lineage.direction !== 'both' || lineage.depth !== 1) return no('The lineage does not cover exactly one hop in both directions.')
  if (lineage.truncated) return no('The lineage is truncated, so it may be missing neighbours.')
  const up = lineage.nodes.filter((n) => (n.hops ?? 0) < 0).map((n) => n.id).sort(), down = lineage.nodes.filter((n) => (n.hops ?? 0) > 0).map((n) => n.id).sort()
  const u = diff(detail.upstream, up), d = diff(detail.downstream, down)
  return u.onlyDetail.length + u.onlyLineage.length + d.onlyDetail.length + d.onlyLineage.length === 0 ? { kind: 'consistent' } : { kind: 'mismatch', upstream: u, downstream: d }
}

/**
 * Detail and summary are separate requests, not one snapshot. Their publication observations are only combined when both come from
 * the same catalog version, the object was actually observed, and both name the same dataset_version AND the same publication instant
 * (compared to the microsecond, so `Z` and `+00:00` agree). The same version published at another time means the dataset was
 * republished between the requests. Anything less cannot be compared: 'unknown'.
 */
export function publicationAgreement(summary: CatalogSummary | undefined, detail: CatalogObjectDetail | undefined): 'same' | 'differs' | 'unknown' {
  const a = summary?.publication.dataset, b = detail?.publication
  if (!summary || !detail || summary.catalog_version !== detail.catalog_version) return 'unknown'
  if (!a || b?.state !== 'observed' || !b.dataset_version || !b.published_at) return 'unknown'
  if (a.dataset_version !== b.dataset_version) return 'differs'
  const x = instantMicros(a.published_at), y = instantMicros(b.published_at)
  return x === undefined || y === undefined ? 'unknown' : x === y ? 'same' : 'differs'
}

const onCatalogRoute = () => window.location.hash.split('?')[0] === '#catalog'

export function useCatalog(api: CatalogApi) {
  const [scope, setScope] = useState<CatalogScope>(() => parseCatalogScope(window.location.hash))
  const filter = useMemo<CatalogFilter>(() => ({ layer: scope.layer, type: scope.type }), [scope.layer, scope.type])

  const summary = useResource((s) => api.getSummary(s), 'summary')
  const objects = useResource((s) => loadObjects(api, filter, s), `list:${filter.layer ?? ''}:${filter.type ?? ''}`)
  const id = scope.object
  const detail = useResource(id ? (s) => api.getObject(id, s) : null, `object:${id ?? ''}`)
  const lineage = useResource(id ? (s) => api.getLineage(id, 'both', 1, s) : null, `lineage:${id ?? ''}`)

  // Filters and search replace the history entry; picking an object adds one, so Back returns to the previous object.
  const write = useCallback((next: CatalogScope, push: boolean) => {
    const hash = catalogHash(next)
    if (window.location.hash !== hash) window.history[push ? 'pushState' : 'replaceState'](window.history.state, '', hash)
    setScope(next)
  }, [])
  const patch = useCallback((p: Partial<CatalogScope>) => write({ ...scope, ...p }, false), [scope, write])
  const select = useCallback((object: string | undefined) => write({ ...scope, object }, true), [scope, write])
  useEffect(() => {
    const read = () => { if (onCatalogRoute()) setScope(parseCatalogScope(window.location.hash)) }
    window.addEventListener('hashchange', read)
    return () => window.removeEventListener('hashchange', read)
  }, [])

  const results = useMemo(() => (objects.data ? searchObjects(objects.data.items, scope.q) : undefined), [objects.data, scope.q])
  const versions = new Set([summary.data?.catalog_version, objects.data?.version, detail.data?.catalog_version, lineage.data?.catalog_version].filter(Boolean))
  const consistency = detail.data && lineage.data ? compareNeighbours(detail.data, lineage.data) : undefined
  const reloadAll = useCallback(() => { summary.reload(); objects.reload(); detail.reload(); lineage.reload() }, [summary, objects, detail, lineage])
  return { scope, summary, objects, detail, lineage, results, consistency, versionSkew: versions.size > 1, patch, select, reloadAll }
}
export type Catalog = ReturnType<typeof useCatalog>
