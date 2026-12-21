import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  QUALITY_CHECK_ID,
  QUALITY_DEFAULT_PAGE_SIZE,
  QUALITY_DIMENSIONS,
  QUALITY_ID_MAX,
  QUALITY_KINDS,
  QUALITY_OBJECT_ID,
  QUALITY_PAGE_MAX,
  QUALITY_PAGE_SIZE_MAX,
  QUALITY_STATUSES,
  type QualityApi,
  type QualityCheckDetail,
  type QualityCheckList,
  type QualityChecksFilter,
  type QualityDimension,
  type QualityEvidence,
  type QualityKind,
  type QualitySnapshotIdentity,
  type QualityStatus,
  type QualitySummary,
} from '../api/quality-types'
import {
  compareQualitySnapshots,
  snapshotIdentityOf,
  type SnapshotComparison,
  type SnapshotDisagreementKind,
  type SnapshotStatus,
} from '../api/quality-validate'
import { useResource, type Resource } from './useResource'

export { compareQualitySnapshots, type SnapshotComparison, type SnapshotDisagreementKind, type SnapshotStatus }

export const QUALITY_TABS = ['checks', 'evidence'] as const
export type QualityTab = (typeof QUALITY_TABS)[number]

export interface QualityScope {
  tab: QualityTab
  dimension?: QualityDimension
  status?: QualityStatus
  kind?: QualityKind
  object_id?: string
  page: number
  pageSize: number
  check?: string
}

export const DEFAULT_QUALITY_SCOPE: QualityScope = {
  tab: 'checks',
  page: 1,
  pageSize: QUALITY_DEFAULT_PAGE_SIZE,
}

const POSITIVE_INT = /^[1-9]\d*$/

function parseBoundedInt(raw: string | undefined, lo: number, hi: number, fallback: number): number {
  if (raw === undefined || !POSITIVE_INT.test(raw)) return fallback
  const n = Number(raw)
  return Number.isSafeInteger(n) && n >= lo && n <= hi ? n : fallback
}

function validObjectId(v: string | undefined): string | undefined {
  return v !== undefined && v.length <= QUALITY_ID_MAX && QUALITY_OBJECT_ID.test(v) ? v : undefined
}

function validCheckId(v: string | undefined): string | undefined {
  return v !== undefined && v.length <= QUALITY_ID_MAX && QUALITY_CHECK_ID.test(v) ? v : undefined
}

/**
 * Strictly parses `#quality?tab=&dimension=&status=&kind=&object_id=&page=&page_size=&check=`.
 * Unknown, repeated, out-of-range, or malformed parameters fall back to their defaults one key at a time.
 * Preserves valid Catalog deep links such as `#quality?object_id=gold.fct_orders`.
 */
export function parseQualityScope(hash: string): QualityScope {
  const q = new URLSearchParams(hash.split('?')[1] ?? '')
  const one = (k: string): string | undefined => {
    const all = q.getAll(k)
    return all.length === 1 ? all[0] : undefined
  }
  const tab = QUALITY_TABS.find((t) => t === one('tab')) ?? 'checks'
  const dimension = QUALITY_DIMENSIONS.find((d) => d === one('dimension'))
  const status = QUALITY_STATUSES.find((s) => s === one('status'))
  const kind = QUALITY_KINDS.find((k) => k === one('kind'))
  const object_id = validObjectId(one('object_id'))
  const page = parseBoundedInt(one('page'), 1, QUALITY_PAGE_MAX, 1)
  const pageSize = parseBoundedInt(one('page_size'), 1, QUALITY_PAGE_SIZE_MAX, QUALITY_DEFAULT_PAGE_SIZE)
  const check = validCheckId(one('check'))
  return { tab, dimension, status, kind, object_id, page, pageSize, check }
}

/** Normalizes programmatic scope changes into strictly valid contract bounds. */
export function normalizeQualityScope(s: QualityScope): QualityScope {
  return {
    tab: QUALITY_TABS.includes(s.tab) ? s.tab : 'checks',
    dimension: s.dimension !== undefined && QUALITY_DIMENSIONS.includes(s.dimension) ? s.dimension : undefined,
    status: s.status !== undefined && QUALITY_STATUSES.includes(s.status) ? s.status : undefined,
    kind: s.kind !== undefined && QUALITY_KINDS.includes(s.kind) ? s.kind : undefined,
    object_id: validObjectId(s.object_id),
    page: Number.isSafeInteger(s.page) && s.page >= 1 && s.page <= QUALITY_PAGE_MAX ? s.page : 1,
    pageSize:
      Number.isSafeInteger(s.pageSize) && s.pageSize >= 1 && s.pageSize <= QUALITY_PAGE_SIZE_MAX
        ? s.pageSize
        : QUALITY_DEFAULT_PAGE_SIZE,
    check: validCheckId(s.check),
  }
}

/** Canonical `#quality` hash omitting defaults (`tab=checks`, `page=1`, `page_size=50`, absent filters/check). */
export function qualityHash(scope: QualityScope): string {
  const s = normalizeQualityScope(scope)
  const q = new URLSearchParams()
  if (s.tab !== 'checks') q.set('tab', s.tab)
  if (s.dimension) q.set('dimension', s.dimension)
  if (s.status) q.set('status', s.status)
  if (s.kind) q.set('kind', s.kind)
  if (s.object_id) q.set('object_id', s.object_id)
  if (s.page !== 1) q.set('page', String(s.page))
  if (s.pageSize !== QUALITY_DEFAULT_PAGE_SIZE) q.set('page_size', String(s.pageSize))
  if (s.check) q.set('check', s.check)
  const query = q.toString()
  return `#quality${query ? `?${query}` : ''}`
}

/** Exact GET path for `/api/v1/quality/checks`, omitting absent filters to match backend parameter validation. */
export function qualityChecksPath(filter: QualityChecksFilter, page: number, pageSize: number): string {
  const q = new URLSearchParams()
  if (filter.dimension) q.set('dimension', filter.dimension)
  if (filter.status) q.set('status', filter.status)
  if (filter.kind) q.set('kind', filter.kind)
  if (filter.object_id) q.set('object_id', filter.object_id)
  q.set('page', String(page))
  q.set('page_size', String(pageSize))
  return `/api/v1/quality/checks?${q.toString()}`
}

export type QualityResourceName = 'summary' | 'checks' | 'detail' | 'evidence'

export interface QualitySnapshotPair {
  left: QualityResourceName
  right: QualityResourceName
  comparison: SnapshotComparison
}

export interface QualitySnapshotState {
  status: SnapshotStatus
  /** True only when at least two responses are loaded and all pairwise snapshot checks agree. */
  canCombine: boolean
  /** True when two or more responses are loaded without confirmed agreement; UI should suppress combined evidence while keeping each response inspectable on its own. */
  suppressCombined: boolean
  pairs: QualitySnapshotPair[]
  disagreements: QualitySnapshotPair[]
  hasPublicationDrift: boolean
  hasAvailabilityChange: boolean
  hasEvidenceDrift: boolean
  hasInventoryDrift: boolean
  againstSummary: Record<'checks' | 'detail' | 'evidence', SnapshotComparison>
  /** First confirmed pairwise disagreement involving each loaded resource (works even when summary fails). */
  disagreementFor: Record<QualityResourceName, QualitySnapshotPair | undefined>
}

export function evaluateQualitySnapshots(loaded: {
  summary?: QualitySummary
  checks?: QualityCheckList
  detail?: QualityCheckDetail
  evidence?: QualityEvidence
}): QualitySnapshotState {
  const identities: Partial<Record<QualityResourceName, QualitySnapshotIdentity>> = {
    summary: loaded.summary ? snapshotIdentityOf(loaded.summary) : undefined,
    checks: loaded.checks ? snapshotIdentityOf(loaded.checks) : undefined,
    detail: loaded.detail ? snapshotIdentityOf(loaded.detail) : undefined,
    evidence: loaded.evidence ? snapshotIdentityOf(loaded.evidence) : undefined,
  }
  const names = (['summary', 'checks', 'detail', 'evidence'] as const).filter((k) => identities[k] !== undefined)
  const pairs: QualitySnapshotPair[] = []
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      pairs.push({
        left: names[i],
        right: names[j],
        comparison: compareQualitySnapshots(identities[names[i]], identities[names[j]]),
      })
    }
  }

  const disagreements = pairs.filter((p) => p.comparison.status === 'disagreement')
  let status: SnapshotStatus = 'unknown'
  if (disagreements.length > 0) {
    status = 'disagreement'
  } else if (pairs.length > 0 && pairs.every((p) => p.comparison.status === 'agreement')) {
    status = 'agreement'
  }

  const hasKind = (kind: SnapshotDisagreementKind) =>
    disagreements.some((p) => p.comparison.status === 'disagreement' && p.comparison.kind === kind)

  const firstDisagreement = (name: QualityResourceName) =>
    disagreements.find((p) => p.left === name || p.right === name)

  return {
    status,
    canCombine: status === 'agreement',
    suppressCombined: pairs.length > 0 && status !== 'agreement',
    pairs,
    disagreements,
    hasPublicationDrift: hasKind('publication_drift'),
    hasAvailabilityChange: hasKind('availability_change'),
    hasEvidenceDrift: hasKind('evidence_drift'),
    hasInventoryDrift: hasKind('inventory_drift'),
    againstSummary: {
      checks: compareQualitySnapshots(identities.summary, identities.checks),
      detail: compareQualitySnapshots(identities.summary, identities.detail),
      evidence: compareQualitySnapshots(identities.summary, identities.evidence),
    },
    disagreementFor: {
      summary: firstDisagreement('summary'),
      checks: firstDisagreement('checks'),
      detail: firstDisagreement('detail'),
      evidence: firstDisagreement('evidence'),
    },
  }
}

interface NavState {
  scope: QualityScope
  epochs: { checks: number; evidence: number; detail: number }
}

const onQualityRoute = () => window.location.hash.split('?')[0] === '#quality'

function advanceEpochs(prev: NavState, nextScope: QualityScope): NavState['epochs'] {
  return {
    checks: nextScope.tab === 'checks' && prev.scope.tab !== 'checks' ? prev.epochs.checks + 1 : prev.epochs.checks,
    evidence: nextScope.tab === 'evidence' && prev.scope.tab !== 'evidence' ? prev.epochs.evidence + 1 : prev.epochs.evidence,
    detail: nextScope.check !== undefined && nextScope.check !== prev.scope.check ? prev.epochs.detail + 1 : prev.epochs.detail,
  }
}

export interface QualityState {
  scope: QualityScope
  filter: QualityChecksFilter
  summary: Resource<QualitySummary>
  checks: Resource<QualityCheckList>
  detail: Resource<QualityCheckDetail>
  evidence: Resource<QualityEvidence>
  snapshot: QualitySnapshotState
  setTab: (tab: QualityTab) => void
  setFilter: (patch: Partial<QualityChecksFilter>) => void
  clearFilters: () => void
  setPage: (page: number) => void
  setPageSize: (pageSize: number) => void
  selectCheck: (checkId: string | undefined) => void
  reloadAll: () => void
}

export function useQuality(api: QualityApi): QualityState {
  const [nav, setNav] = useState<NavState>(() => ({
    scope: parseQualityScope(window.location.hash),
    epochs: { checks: 0, evidence: 0, detail: 0 },
  }))
  const navRef = useRef(nav)
  useEffect(() => {
    navRef.current = nav
  }, [nav])

  const { scope, epochs } = nav
  const filter = useMemo<QualityChecksFilter>(
    () => ({
      dimension: scope.dimension,
      status: scope.status,
      kind: scope.kind,
      object_id: scope.object_id,
    }),
    [scope.dimension, scope.status, scope.kind, scope.object_id],
  )

  const summary = useResource((s) => api.getSummary(s), 'quality:summary')

  const checksActive = scope.tab === 'checks'
  const checksKey = checksActive
    ? `quality:checks:${epochs.checks}:${scope.dimension ?? ''}:${scope.status ?? ''}:${scope.kind ?? ''}:${scope.object_id ?? ''}:${scope.page}:${scope.pageSize}`
    : 'quality:checks:idle'
  const checks = useResource(
    checksActive ? (s) => api.listChecks(filter, scope.page, scope.pageSize, s) : null,
    checksKey,
  )

  const checkId = scope.check
  const detailKey = checkId ? `quality:detail:${epochs.detail}:${checkId}` : 'quality:detail:idle'
  const detail = useResource(checkId ? (s) => api.getCheck(checkId, s) : null, detailKey)

  const evidenceActive = scope.tab === 'evidence'
  const evidenceKey = evidenceActive ? `quality:evidence:${epochs.evidence}` : 'quality:evidence:idle'
  const evidence = useResource(evidenceActive ? (s) => api.getEvidence(s) : null, evidenceKey)

  const commit = useCallback((updater: (prev: QualityScope) => QualityScope, push: boolean) => {
    const prev = navRef.current
    const nextScope = normalizeQualityScope(updater(prev.scope))
    const hash = qualityHash(nextScope)
    if (window.location.hash !== hash) {
      window.history[push ? 'pushState' : 'replaceState'](window.history.state, '', hash)
    }
    const nextState: NavState = { scope: nextScope, epochs: advanceEpochs(prev, nextScope) }
    navRef.current = nextState
    setNav(nextState)
  }, [])

  const setTab = useCallback((tab: QualityTab) => commit((s) => ({ ...s, tab }), true), [commit])
  const setFilter = useCallback(
    (patch: Partial<QualityChecksFilter>) =>
      commit((s) => {
        const next: QualityScope = { ...s, ...patch }
        const changed =
          next.dimension !== s.dimension ||
          next.status !== s.status ||
          next.kind !== s.kind ||
          next.object_id !== s.object_id
        return changed ? { ...next, page: 1 } : next
      }, false),
    [commit],
  )
  const clearFilters = useCallback(
    () => commit((s) => ({ ...s, dimension: undefined, status: undefined, kind: undefined, object_id: undefined, page: 1 }), false),
    [commit],
  )
  const setPage = useCallback((page: number) => commit((s) => ({ ...s, page }), true), [commit])
  const setPageSize = useCallback(
    (pageSize: number) => commit((s) => (s.pageSize === pageSize ? s : { ...s, pageSize, page: 1 }), false),
    [commit],
  )
  const selectCheck = useCallback((check: string | undefined) => commit((s) => ({ ...s, check }), true), [commit])

  useEffect(() => {
    const syncFromHash = () => {
      if (!onQualityRoute()) return
      const prev = navRef.current
      const nextScope = parseQualityScope(window.location.hash)
      if (qualityHash(prev.scope) === qualityHash(nextScope)) return
      const nextState: NavState = { scope: nextScope, epochs: advanceEpochs(prev, nextScope) }
      navRef.current = nextState
      setNav(nextState)
    }
    window.addEventListener('hashchange', syncFromHash)
    window.addEventListener('popstate', syncFromHash)
    return () => {
      window.removeEventListener('hashchange', syncFromHash)
      window.removeEventListener('popstate', syncFromHash)
    }
  }, [])

  const snapshot = useMemo(
    () =>
      evaluateQualitySnapshots({
        summary: summary.data,
        checks: checks.data,
        detail: detail.data,
        evidence: evidence.data,
      }),
    [summary.data, checks.data, detail.data, evidence.data],
  )

  const { reload: reloadSummary } = summary
  const { reload: reloadChecks } = checks
  const { reload: reloadDetail } = detail
  const { reload: reloadEvidence } = evidence
  const reloadAll = useCallback(() => {
    reloadSummary()
    reloadChecks()
    reloadDetail()
    reloadEvidence()
  }, [reloadSummary, reloadChecks, reloadDetail, reloadEvidence])

  return {
    scope,
    filter,
    summary,
    checks,
    detail,
    evidence,
    snapshot,
    setTab,
    setFilter,
    clearFilters,
    setPage,
    setPageSize,
    selectCheck,
    reloadAll,
  }
}
