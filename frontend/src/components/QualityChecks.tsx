import {
  QUALITY_DIMENSIONS,
  QUALITY_KINDS,
  QUALITY_PAGE_MAX,
  QUALITY_STATUSES,
  type QualityCheckList,
  type QualityChecksFilter,
  type QualityDimension,
  type QualityKind,
  type QualityStatus,
} from '../api/quality-types'
import type { ApiError } from '../api/errors'
import { formatInt } from '../lib/format'
import { DIMENSION_LABELS, KIND_LABELS, STATUS_LABELS, formatFailureRows } from '../lib/qualityLabels'
import { qualityHash, type QualityScope } from '../state/useQuality'
import { QualityStatusMark } from './QualitySummary'
import { Panel, Skeleton, StateMessage, errorState } from './ui'

const field = 'surface h-9 w-full min-w-0 rounded-[10px] px-2.5 text-[13px] text-ink'
const fieldLabel = 'text-[12px] font-medium text-ink3'
const PAGE_SIZE_OPTIONS = [10, 25, 50, 100] as const

export interface QualityChecksProps {
  scope: QualityScope
  data?: QualityCheckList
  loading: boolean
  error?: ApiError
  onRetry: () => void
  onFilterChange: (patch: Partial<QualityChecksFilter>) => void
  onClearFilters: () => void
  onPageChange: (page: number) => void
  onPageSizeChange: (pageSize: number) => void
  onSelectCheck: (checkId: string) => void
}

export function QualityChecks({
  scope,
  data,
  loading,
  error,
  onRetry,
  onFilterChange,
  onClearFilters,
  onPageChange,
  onPageSizeChange,
  onSelectCheck,
}: QualityChecksProps) {
  const hasFilters = Boolean(scope.dimension || scope.status || scope.kind || scope.object_id)
  const pageSizes = PAGE_SIZE_OPTIONS.includes(scope.pageSize as (typeof PAGE_SIZE_OPTIONS)[number])
    ? [...PAGE_SIZE_OPTIONS]
    : [...PAGE_SIZE_OPTIONS, scope.pageSize].sort((a, b) => a - b)

  const totalItems = data?.total_items ?? 0
  const totalPages = Math.min(QUALITY_PAGE_MAX, Math.max(1, Math.ceil(totalItems / scope.pageSize)))
  const startIndex = totalItems === 0 || (data?.items.length ?? 0) === 0 ? 0 : (scope.page - 1) * scope.pageSize + 1
  const endIndex = startIndex === 0 ? 0 : startIndex + (data?.items.length ?? 0) - 1

  const errView = error
    ? error.code === 'VALIDATION_ERROR'
      ? { kind: 'error' as const, message: error.message }
      : errorState(error)
    : undefined

  return (
    <Panel
      title="Checks"
      description="Server-filtered check inventory and recorded results for the observed publication."
      actions={
        hasFilters ? (
          <button
            type="button"
            onClick={onClearFilters}
            className="rounded-[9px] border border-line bg-panel px-2.5 py-1 text-[12.5px] font-medium text-accent transition hover:bg-hover"
          >
            Clear filters
          </button>
        ) : undefined
      }
    >
      <div className="grid gap-3">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="grid min-w-0 gap-1">
            <label htmlFor="quality-dimension" className={fieldLabel}>
              Dimension
            </label>
            <select
              id="quality-dimension"
              value={scope.dimension ?? ''}
              onChange={(e) =>
                onFilterChange({ dimension: (e.target.value || undefined) as QualityDimension | undefined })
              }
              className={field}
            >
              <option value="">All dimensions</option>
              {QUALITY_DIMENSIONS.map((d) => (
                <option key={d} value={d}>
                  {DIMENSION_LABELS[d]}
                </option>
              ))}
            </select>
          </div>

          <div className="grid min-w-0 gap-1">
            <label htmlFor="quality-status" className={fieldLabel}>
              Status
            </label>
            <select
              id="quality-status"
              value={scope.status ?? ''}
              onChange={(e) => onFilterChange({ status: (e.target.value || undefined) as QualityStatus | undefined })}
              className={field}
            >
              <option value="">All statuses</option>
              {QUALITY_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {STATUS_LABELS[s]}
                </option>
              ))}
            </select>
          </div>

          <div className="grid min-w-0 gap-1">
            <label htmlFor="quality-kind" className={fieldLabel}>
              Kind
            </label>
            <select
              id="quality-kind"
              value={scope.kind ?? ''}
              onChange={(e) => onFilterChange({ kind: (e.target.value || undefined) as QualityKind | undefined })}
              className={field}
            >
              <option value="">All kinds</option>
              {QUALITY_KINDS.map((k) => (
                <option key={k} value={k}>
                  {KIND_LABELS[k]}
                </option>
              ))}
            </select>
          </div>

          <div className="grid min-w-0 gap-1">
            <label htmlFor="quality-page-size" className={fieldLabel}>
              Per page
            </label>
            <select
              id="quality-page-size"
              value={String(scope.pageSize)}
              onChange={(e) => onPageSizeChange(Number(e.target.value))}
              className={field}
            >
              {pageSizes.map((n) => (
                <option key={n} value={String(n)}>
                  {n} checks
                </option>
              ))}
            </select>
          </div>
        </div>

        {scope.object_id && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-line bg-panel2 px-3 py-2 text-[12.5px]">
            <span className="min-w-0 break-all text-ink2">
              Catalog object:{' '}
              <a
                href={`#catalog?object=${encodeURIComponent(scope.object_id)}`}
                className="font-mono font-medium text-accent underline-offset-4 hover:underline"
              >
                {scope.object_id}
              </a>
            </span>
            <button
              type="button"
              onClick={() => onFilterChange({ object_id: undefined })}
              className="shrink-0 font-medium text-accent hover:underline"
            >
              Clear object filter
            </button>
          </div>
        )}

        <p aria-live="polite" className="num m-0 text-[12.5px] text-ink3">
          {data
            ? totalItems === 0
              ? '0 matching checks.'
              : startIndex === 0
                ? `Page ${formatInt(scope.page)} is empty (${formatInt(totalItems)} matching checks total).`
                : `Showing ${formatInt(startIndex)}–${formatInt(endIndex)} of ${formatInt(totalItems)} checks.`
            : loading
              ? 'Loading checks…'
              : 'Checks are not loaded.'}
        </p>
      </div>

      <div className="mt-4">
        {loading && (
          <div role="status" aria-busy="true" aria-label="Loading quality checks" className="grid gap-2">
            {[0, 1, 2, 3, 4].map((i) => (
              <Skeleton key={i} className="h-16 w-full" />
            ))}
          </div>
        )}

        {!loading && errView && error && (
          <StateMessage
            {...errView}
            title="Checks could not be loaded"
            requestId={error.requestId}
            onRetry={onRetry}
            compact
          />
        )}

        {!loading && !error && data && data.items.length === 0 && (
          <div className="grid gap-2">
            <StateMessage
              compact
              kind="empty"
              title={
                totalItems > 0
                  ? 'No checks on this page'
                  : scope.object_id && !scope.dimension && !scope.status && !scope.kind
                    ? 'No direct checks for this catalog object'
                    : hasFilters
                      ? 'No checks match these filters'
                      : 'No quality checks declared'
              }
              message={
                totalItems > 0
                  ? `Only ${formatInt(totalPages)} ${totalPages === 1 ? 'page exists' : 'pages exist'} for this filter.`
                  : scope.object_id && !scope.dimension && !scope.status && !scope.kind
                    ? `No declared quality checks directly target ${scope.object_id}. Absence of direct checks is not evidence of passing or failing; clear the object filter to inspect all checks.`
                    : hasFilters
                      ? 'Adjust or clear the active filters to see checks.'
                      : 'The active inventory lists no quality checks.'
              }
            />
            {totalItems > 0 && scope.page > 1 && (
              <div className="text-center">
                <button
                  type="button"
                  onClick={() => onPageChange(1)}
                  className="rounded-[10px] px-3 py-1.5 text-[13px] font-medium text-accent hover:bg-hover"
                >
                  Return to page 1
                </button>
              </div>
            )}
          </div>
        )}

        {!loading && !error && data && data.items.length > 0 && (
          <ul id="quality-checks" aria-label="Quality checks" className="m-0 grid max-h-[34rem] list-none gap-1.5 overflow-y-auto p-0 pr-0.5">
            {data.items.map((item) => {
              const selected = item.id === scope.check
              return (
                <li key={item.id}>
                  <a
                    data-check-id={item.id}
                    href={qualityHash({ ...scope, check: item.id })}
                    aria-current={selected ? 'true' : undefined}
                    onClick={(e) => {
                      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
                      e.preventDefault()
                      onSelectCheck(item.id)
                    }}
                    className={`block min-w-0 rounded-[10px] border px-3 py-2.5 transition-colors ${
                      selected
                        ? 'border-accent bg-accentsoft/50 text-ink'
                        : 'border-transparent bg-panel text-ink2 hover:border-line hover:bg-hover hover:text-ink'
                    }`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
                      <span className="min-w-0 flex-1 text-[13.5px] font-medium text-ink [overflow-wrap:anywhere]">
                        {item.name}
                      </span>
                      <QualityStatusMark status={item.status} compact />
                    </div>
                    <span className="mt-0.5 block break-all font-mono text-[11.5px] text-ink3">{item.id}</span>
                    <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11.5px] text-ink3">
                      <span>{DIMENSION_LABELS[item.dimension]}</span>
                      <span aria-hidden>·</span>
                      <span>{KIND_LABELS[item.kind]}</span>
                      <span aria-hidden>·</span>
                      <span className={item.gates_publication ? 'font-medium text-ink2' : 'text-ink3'}>
                        {item.gates_publication ? 'Gates publication' : 'Runtime observation'}
                      </span>
                      <span aria-hidden>·</span>
                      <span className="num">{formatFailureRows(item.failure_rows, item.status)}</span>
                    </div>
                  </a>
                </li>
              )
            })}
          </ul>
        )}
      </div>

      {!loading && !error && data && (totalItems > 0 || scope.page > 1) && (
        <nav aria-label="Checks pagination" className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
          <button
            type="button"
            disabled={scope.page <= 1}
            onClick={() => onPageChange(scope.page - 1)}
            className="rounded-[9px] border border-line bg-panel px-3 py-1.5 text-[12.5px] font-medium text-ink transition hover:bg-hover disabled:cursor-not-allowed disabled:opacity-45"
          >
            Previous
          </button>
          <span className="num text-[12.5px] text-ink3">
            Page {formatInt(scope.page)} of {formatInt(totalPages)}
          </span>
          <button
            type="button"
            disabled={scope.page >= totalPages}
            onClick={() => onPageChange(scope.page + 1)}
            className="rounded-[9px] border border-line bg-panel px-3 py-1.5 text-[12.5px] font-medium text-ink transition hover:bg-hover disabled:cursor-not-allowed disabled:opacity-45"
          >
            Next
          </button>
        </nav>
      )}
    </Panel>
  )
}
