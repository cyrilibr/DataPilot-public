import type { ReactNode, RefObject } from 'react'
import type { ApiError } from '../api/errors'
import type { QualityCheckDetail as QualityCheckDetailData } from '../api/quality-types'
import {
  AVAILABILITY_LABELS,
  DIMENSION_LABELS,
  INVENTORY_ORIGIN_LABELS,
  KIND_LABELS,
  SEVERITY_LABELS,
  SOURCE_LABELS,
  formatCompletedAt,
  formatFailureRows,
  formatNullableText,
  shortDigest,
} from '../lib/qualityLabels'
import type { QualitySnapshotPair } from '../state/useQuality'
import { QualityStatusMark } from './QualitySummary'
import { Chip, Panel, Skeleton, StateMessage, errorState } from './ui'

const mono = 'font-mono text-[12.5px] break-all'

function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="m-0 grid gap-x-6 gap-y-2.5 md:grid-cols-[minmax(0,10.5rem)_minmax(0,1fr)]">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-[12.5px] text-ink3">{k}</dt>
          <dd className="m-0 min-w-0 text-[13px] text-ink break-words">{v}</dd>
        </div>
      ))}
    </dl>
  )
}

export interface QualityCheckDetailProps {
  selectedCheckId?: string
  data?: QualityCheckDetailData
  loading: boolean
  error?: ApiError
  snapshotDisagreement?: QualitySnapshotPair
  headingRef: RefObject<HTMLHeadingElement | null>
  /** Focus fallback when the check that opened the inspector is no longer listed. */
  emptyInspectorRef?: RefObject<HTMLElement | null>
  onRetry: () => void
  onReloadAll: () => void
  onClearSelection: () => void
  onFilterObject: (objectId: string) => void
  onInspectCheck?: (checkId: string) => void
}

export function QualityCheckDetail({
  selectedCheckId,
  data,
  loading,
  error,
  snapshotDisagreement,
  headingRef,
  emptyInspectorRef,
  onRetry,
  onReloadAll,
  onClearSelection,
  onFilterObject,
  onInspectCheck,
}: QualityCheckDetailProps) {
  if (!selectedCheckId) {
    return (
      <section
        ref={emptyInspectorRef}
        tabIndex={-1}
        aria-label="Check inspector"
        className="surface min-w-0 rounded-[14px] p-5 outline-none focus-visible:outline-2 focus-visible:outline-accent"
      >
        <StateMessage
          compact
          kind="empty"
          title="Select a check"
          message="Its declared definition, expected condition, observed result, failure rows, and catalog objects appear here."
        />
      </section>
    )
  }

  if (loading) {
    return (
      <div role="status" aria-busy="true" aria-label="Loading check detail" className="surface min-w-0 rounded-[14px] p-5">
        <Skeleton className="h-6 w-64 max-w-full" />
        <Skeleton className="mt-2 h-4 w-80 max-w-full" />
        <Skeleton className="mt-5 h-36 w-full" />
      </div>
    )
  }

  if (error?.code === 'NOT_FOUND') {
    return (
      <section aria-label="Check inspector" className="surface min-w-0 rounded-[14px] p-5">
        <StateMessage
          compact
          kind="empty"
          title="No such quality check"
          message={`${selectedCheckId} is not present in the active quality inventory. The link may be out of date.`}
          requestId={error.requestId}
        />
        <div className="text-center">
          <button
            type="button"
            onClick={onClearSelection}
            className="rounded-[10px] px-3 py-1.5 text-[13px] font-medium text-accent hover:bg-hover"
          >
            Clear selection
          </button>
        </div>
      </section>
    )
  }

  if (error) {
    const view = error.code === 'VALIDATION_ERROR' ? { kind: 'error' as const, message: error.message } : errorState(error)
    return (
      <section aria-label="Check inspector" className="surface min-w-0 rounded-[14px] p-5">
        <StateMessage
          {...view}
          title="Check detail could not be loaded"
          requestId={error.requestId}
          onRetry={onRetry}
          compact
        />
      </section>
    )
  }

  if (!data) return null

  const { definition: def, result } = data
  const disagreementReason =
    snapshotDisagreement?.comparison.status === 'disagreement' ? snapshotDisagreement.comparison.reason : undefined

  return (
    <div className="grid min-w-0 gap-4">
      <section aria-label="Check inspector" className="surface min-w-0 rounded-[14px] p-4 md:px-6 md:py-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h2
              ref={headingRef}
              tabIndex={-1}
              className="m-0 text-[19px] font-medium leading-snug tracking-[-0.025em] text-ink outline-none break-words"
            >
              {def.name}
            </h2>
            <p className={`${mono} m-0 mt-1 text-ink3`}>{def.id}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {onInspectCheck && (
              <button
                type="button"
                onClick={() => onInspectCheck(def.id)}
                className="rounded-[9px] border border-line bg-panel px-2.5 py-1 text-[12.5px] font-medium text-ink2 transition hover:bg-hover hover:text-ink"
              >
                Inspect evidence
              </button>
            )}
            <button
              type="button"
              onClick={onClearSelection}
              className="rounded-[9px] border border-line bg-panel px-2.5 py-1 text-[12.5px] font-medium text-ink3 transition hover:bg-hover hover:text-ink"
            >
              Close
            </button>
          </div>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
          <QualityStatusMark status={result.status} />
          <Chip tone={def.gates_publication ? 'accent' : 'neutral'} dashed={!def.gates_publication}>
            {def.gates_publication ? 'Gates publication' : 'Runtime observation'}
          </Chip>
          <span className="text-[12.5px] text-ink3">
            {DIMENSION_LABELS[def.dimension]} · {KIND_LABELS[def.kind]} · {SEVERITY_LABELS[def.severity]}
          </span>
        </div>

        {disagreementReason && (
          <p className="m-0 mt-4 rounded-[10px] border border-caution bg-cautionsoft/40 px-3 py-2 text-[12.5px] text-ink">
            <strong className="font-medium text-caution">Snapshot differs from another loaded response.</strong>{' '}
            {disagreementReason} Showing this check response independently.{' '}
            <button type="button" onClick={onReloadAll} className="font-medium text-accent underline">
              Reload all
            </button>
          </p>
        )}
      </section>

      <Panel title="Definition and expected condition">
        <Facts
          rows={[
            ['Definition', def.definition],
            ['Expected condition', def.expected],
            ['Dimension', DIMENSION_LABELS[def.dimension]],
            ['Check kind', KIND_LABELS[def.kind]],
            ['Severity', SEVERITY_LABELS[def.severity]],
            ['Publication gating', def.gates_publication ? 'Yes — required to pass for publication eligibility' : 'No — evaluated at request time'],
            ['Evidence source', SOURCE_LABELS[def.source]],
            ...(def.columns.length > 0
              ? [['Columns', <span key="cols" className={mono}>{def.columns.join(', ')}</span>] as [string, ReactNode]]
              : []),
            ...(def.dbt_name !== null
              ? [['dbt test name', <span key="dbt" className={mono}>{def.dbt_name}</span>] as [string, ReactNode]]
              : []),
            ...(def.dbt_unique_id !== null
              ? [['dbt unique ID', <span key="uid" className={mono}>{def.dbt_unique_id}</span>] as [string, ReactNode]]
              : []),
          ]}
        />
      </Panel>

      <Panel title="Observed result and execution metadata">
        <Facts
          rows={[
            ['Status', <QualityStatusMark key="st" status={result.status} />],
            [
              'Observed',
              formatNullableText(result.observed, result.status === 'unavailable' ? 'Unavailable' : 'Not reported'),
            ],
            [
              'Failure rows',
              <span key="fr" className="num">
                {formatFailureRows(result.failure_rows, result.status)}
              </span>,
            ],
            [
              'Completed at',
              <span key="ca" className="num">
                {formatCompletedAt(result.completed_at, result.status)}
              </span>,
            ],
            [
              'Evidence reference',
              result.evidence_ref ? (
                <span className={mono}>{result.evidence_ref}</span>
              ) : (
                <span className="text-ink3">
                  {result.status === 'unavailable' ? 'Unavailable' : 'Not reported'}
                </span>
              ),
            ],
            ...(result.reason !== null
              ? [['Status reason', <span key="rsn" className={mono}>{result.reason}</span>] as [string, ReactNode]]
              : []),
            ['Evidence availability', AVAILABILITY_LABELS[data.evidence_availability]],
            [
              'Dataset version',
              data.dataset_version ? (
                <span className={mono}>{data.dataset_version}</span>
              ) : (
                <span className="text-ink3">Unavailable</span>
              ),
            ],
            [
              'Evidence digest',
              data.evidence_digest ? (
                <span className={mono}>{shortDigest(data.evidence_digest)}</span>
              ) : (
                <span className="text-ink3">Not retained</span>
              ),
            ],
            [
              'Inventory',
              <>
                {INVENTORY_ORIGIN_LABELS[data.inventory_origin]}{' '}
                <span className="font-mono text-[12px] text-ink3">({shortDigest(data.inventory_digest)})</span>
              </>,
            ],
          ]}
        />
      </Panel>

      <Panel
        title="Associated catalog objects"
        description="Open an object in the Data Catalog or narrow this check list to checks covering that object."
      >
        <ul className="m-0 grid list-none gap-2 p-0">
          {def.objects.map((oid) => (
            <li
              key={oid}
              className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-line px-3 py-2"
            >
              <a
                href={`#catalog?object=${encodeURIComponent(oid)}`}
                className={`${mono} font-medium text-ink transition hover:text-accent hover:underline`}
              >
                {oid}
              </a>
              <button
                type="button"
                onClick={() => onFilterObject(oid)}
                className="shrink-0 rounded-[8px] border border-line bg-panel px-2.5 py-1 text-[12px] font-medium text-ink2 transition hover:bg-hover hover:text-ink"
              >
                Filter checks
              </button>
            </li>
          ))}
        </ul>
      </Panel>
    </div>
  )
}
