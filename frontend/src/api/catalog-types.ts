// Mirrors the four accepted Catalog endpoints (contracts/openapi.yaml at backend commit 3d887cb, DP-06A):
// GET /catalog, /catalog/objects, /catalog/objects/{object_id}, /catalog/lineage. Nothing else of the backend is mirrored here.
export const LAYERS = ['source', 'bronze', 'silver', 'gold', 'reporting', 'metric'] as const
export type Layer = (typeof LAYERS)[number]
export const OBJECT_TYPES = ['source_file', 'table', 'model', 'view', 'metric'] as const
export type ObjectType = (typeof OBJECT_TYPES)[number]
export const TIERS = ['documented', 'declared', 'source_inspected', 'observed', 'verified'] as const
export type Tier = (typeof TIERS)[number]
export const EDGE_KINDS = ['ingest', 'transform', 'release', 'serve', 'metric_input'] as const
export type EdgeKind = (typeof EDGE_KINDS)[number]
export type Direction = 'upstream' | 'downstream' | 'both'

/** `^(source|bronze|silver|gold|reporting|metric)\.[a-z0-9_]+(\.[a-z0-9]+)?$`, at most 100 characters. */
export const OBJECT_ID = /^(source|bronze|silver|gold|reporting|metric)\.[a-z0-9_]+(\.[a-z0-9]+)?$/
export const ID_MAX = 100
/** The server caps one lineage answer at this many nodes (backend MAX_NODES) and at 1000 edges. Above either, `truncated` is true. */
export const LINEAGE_MAX_NODES = 200
export const LINEAGE_MAX_EDGES = 1000
export const PAGE_SIZE_MAX = 100
export const PAGE_MAX = 1000

export interface CatalogEvidence { tier: Tier; kind: string; source: string }
export interface CatalogGrain { text: string; tier: Tier; source: string }
export interface CatalogKey { columns: string[]; kind: 'primary_key_constraint' | 'tested_unique' | 'logical'; tier: Tier; source: string }
export interface CatalogColumn { name: string; data_type: string | null; tests: string[]; in_approved_projection: boolean | null }
export interface CatalogRelationship { column: string; references: string; references_column: string; tier: Tier; source: string }
export interface CatalogDefinition { path: string; sha256: string }
export interface CatalogMetricInput { column: string; view: string; role: 'numerator' | 'denominator'; shape: 'kpi' | 'category' }
export interface CatalogMetric {
  metric: string; label: string | null; unit: string; definition: string; documented_formula: string | null
  multiplier: number; divisor: number; inputs: CatalogMetricInput[]; grain: string; null_handling: string; rounding: string
  api_operations: string[]; implemented_in: string; notes: string[]
}
export interface CatalogObject {
  id: string; name: string; layer: Layer; type: ObjectType; description: string | null
  grain: CatalogGrain | null; keys: CatalogKey[] | null; columns: CatalogColumn[] | null
  column_coverage: 'complete' | 'tested_columns_only' | 'unavailable'
  relationships: CatalogRelationship[]; definition: CatalogDefinition | null; serving_relation: string | null
  published: boolean | null; observable: boolean; metric: CatalogMetric | null
  evidence: CatalogEvidence[]; unavailable: string[]
}
export interface CatalogEdge {
  id: string; source: string; target: string; kind: EdgeKind; tier: Tier
  /** `conditional` means inside a Jinja branch or loop: possible, not certain. */
  dependency: 'static' | 'conditional'; evidence: CatalogEvidence[]; detail: string | null
}
export interface CatalogUnresolved { object_id: string; expression: string; reason: string; source: string }
export interface CatalogUnavailable { facet: string; reason: string }

export interface CatalogCounts {
  objects: number; edges: number; unresolved: number
  by_layer: Record<string, number>; by_type: Record<string, number>; edges_by_kind: Record<string, number>; edges_by_tier: Record<string, number>
}
export interface CatalogDatasetIdentity { dataset_version: string; source: string; published_at: string; coverage_start: string; coverage_end: string }
export interface CatalogViewObservation { object_id: string; state: 'observed'; columns_match: boolean }
export type ClaimStatus = 'observed' | 'verified' | 'not_established' | 'source_inspected' | 'unavailable'
export interface CatalogClaim { claim: string; status: ClaimStatus; basis: string }
export interface CatalogIdentityEvidence { status: 'recognized' | 'malformed' | 'source_mismatch' | 'unavailable'; archive_sha256: string | null; published_revision: string | null }
/** What the API saw of the published warehouse when it answered. `not_observed` carries the reason; claims are stated one by one. */
export interface CatalogPublication {
  state: 'observed' | 'not_observed'; reason: 'not_configured' | 'observation_failed' | null
  dataset: CatalogDatasetIdentity | null; identity: CatalogIdentityEvidence; checkout_revision: string
  definitions: 'identical' | 'different' | 'unknown'; views: CatalogViewObservation[]; claims: CatalogClaim[]
}
export interface CatalogSummary {
  schema_version: string; catalog_version: string; source_revision: string; dataset: Record<string, string>
  counts: CatalogCounts; evidence_tiers: Record<string, string>; unavailable: CatalogUnavailable[]; publication: CatalogPublication
}
export interface CatalogObjectItem { id: string; name: string; layer: Layer; type: ObjectType; description: string | null }
export interface CatalogObjectList { catalog_version: string; page: number; page_size: number; total_items: number; items: CatalogObjectItem[] }
/** Observed per request. Requests are not one transaction: compare `dataset_version` across responses before combining them. */
export interface CatalogObjectPublication { state: 'observed' | 'not_observed' | 'not_observable'; columns_match: boolean | null; dataset_version: string | null; published_at: string | null }
export interface CatalogObjectDetail { catalog_version: string; object: CatalogObject; upstream: string[]; downstream: string[]; publication: CatalogObjectPublication }
/** `hops` < 0 is upstream, > 0 downstream, 0 the focus; `null` only in the whole-graph view (no focus). */
export interface CatalogLineageNode { id: string; name: string; layer: Layer; type: ObjectType; hops: number | null }
export interface CatalogLineage {
  catalog_version: string; focus: string | null; direction: Direction; depth: number
  /** True when the answer hit the server's node or edge limit. The number of omitted nodes is not reported. */
  truncated: boolean; nodes: CatalogLineageNode[]; edges: CatalogEdge[]; unresolved: CatalogUnresolved[]
}

export interface CatalogFilter { layer?: Layer; type?: ObjectType }

/** Raw client (HTTP or fixture). Responses are unchecked. */
export interface CatalogTransport {
  getSummary(signal?: AbortSignal): Promise<unknown>
  listObjects(filter: CatalogFilter, page: number, pageSize: number, signal?: AbortSignal): Promise<unknown>
  getObject(id: string, signal?: AbortSignal): Promise<unknown>
  getLineage(id: string | null, direction: Direction, depth: number, signal?: AbortSignal): Promise<unknown>
}
/** What the app uses: every response is validated, and bound to the request it answers. */
export interface CatalogApi {
  getSummary(signal?: AbortSignal): Promise<CatalogSummary>
  listObjects(filter: CatalogFilter, page: number, pageSize: number, signal?: AbortSignal): Promise<CatalogObjectList>
  getObject(id: string, signal?: AbortSignal): Promise<CatalogObjectDetail>
  getLineage(id: string, direction: Direction, depth: number, signal?: AbortSignal): Promise<CatalogLineage>
}
