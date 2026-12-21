import type { ApiError } from '../api/errors'
import type { QualityEvidence as QualityEvidenceData } from '../api/quality-types'
import { isPublicationEligibleEvidence } from '../api/quality-validate'
import { formatInt } from '../lib/format'
import {
  AVAILABILITY_LABELS,
  COMPLETENESS_LABELS,
  PUBLICATION_STATE_LABELS,
  formatDatasetSource,
  formatNullableText,
} from '../lib/qualityLabels'
import type { QualitySnapshotPair } from '../state/useQuality'
import { ModelStatusMark } from './QualitySummary'
import { Chip, Panel, Skeleton, StateMessage, errorState } from './ui'

const mono = 'font-mono text-[12.5px] break-all'
const th = 'px-3 py-2 text-left text-[12px] font-medium text-ink3 whitespace-nowrap'
const thNum = 'px-3 py-2 text-right text-[12px] font-medium text-ink3 whitespace-nowrap'
const td = 'px-3 py-2 align-top text-[13px] text-ink2'
const tdNum = 'num px-3 py-2 align-top text-right text-[13px] text-ink whitespace-nowrap'

export interface QualityEvidenceProps {
  data?: QualityEvidenceData
  loading: boolean
  error?: ApiError
  mode: 'mock' | 'real'
  snapshotDisagreement?: QualitySnapshotPair
  onRetry: () => void
  onReloadAll: () => void
  onInspect?: (itemId: string) => void
}

export function QualityEvidence({
  data,
  loading,
  error,
  mode,
  snapshotDisagreement,
  onRetry,
  onReloadAll,
  onInspect,
}: QualityEvidenceProps) {
  if (loading) {
    return (
      <div role="status" aria-busy="true" aria-label="Loading publication evidence" className="grid gap-4">
        <div className="surface rounded-[14px] p-5">
          <Skeleton className="h-5 w-56 max-w-full" />
          <Skeleton className="mt-3 h-24 w-full" />
        </div>
        <div className="surface rounded-[14px] p-5">
          <Skeleton className="h-5 w-48 max-w-full" />
          <Skeleton className="mt-3 h-40 w-full" />
        </div>
      </div>
    )
  }

  if (error) {
    const view = error.code === 'VALIDATION_ERROR' ? { kind: 'error' as const, message: error.message } : errorState(error)
    return (
      <section aria-label="Models and reconciliation" className="surface min-w-0 rounded-[14px] p-5">
        <StateMessage
          {...view}
          title="Publication evidence could not be loaded"
          requestId={error.requestId}
          onRetry={onRetry}
          compact
        />
      </section>
    )
  }

  if (!data) return null

  const pub = data.publication
  const evState = pub.evidence
  const disagreementReason =
    snapshotDisagreement?.comparison.status === 'disagreement' ? snapshotDisagreement.comparison.reason : undefined

  const snapshotNotice = disagreementReason ? (
    <p className="m-0 rounded-[10px] border border-caution bg-cautionsoft/40 px-4 py-2.5 text-[13px] text-ink">
      <strong className="font-medium text-caution">Evidence snapshot differs from another loaded response.</strong>{' '}
      {disagreementReason} Showing this evidence response independently.{' '}
      <button type="button" onClick={onReloadAll} className="font-medium text-accent underline">
        Reload all
      </button>
    </p>
  ) : null

  if (!data.identity) {
    return (
      <div className="grid min-w-0 gap-4">
        {snapshotNotice}
        <Panel
          title="Models and source reconciliation"
          description={evState.explanation}
          actions={
            <div className="flex flex-wrap items-center gap-3">
              <Chip tone={evState.availability === 'not_retained' || evState.availability === 'not_installed' ? 'neutral' : 'caution'} dashed>
                {AVAILABILITY_LABELS[evState.availability]}
              </Chip>
              {onInspect && (
                <button
                  type="button"
                  onClick={() => onInspect('evidence:publication')}
                  className="rounded-[9px] border border-line bg-panel px-2.5 py-1 text-[12.5px] font-medium text-ink2 transition hover:bg-hover hover:text-ink"
                >
                  Inspect evidence
                </button>
              )}
            </div>
          }
        >
          <StateMessage
            compact
            kind="unavailable"
            title={`No retained execution evidence (${AVAILABILITY_LABELS[evState.availability]})`}
            message="Model execution results and source-to-Silver reconciliation counts are shown only when validated retained evidence exists for the observed publication. Unavailable evidence is never treated as passing."
          />
          <dl className="m-0 mt-4 grid gap-x-6 gap-y-2 border-t border-line pt-4 text-[13px] sm:grid-cols-[minmax(0,11.5rem)_minmax(0,1fr)]">
            <dt className="text-ink3">Publication state</dt>
            <dd className="m-0 min-w-0 text-ink">{PUBLICATION_STATE_LABELS[pub.state]}</dd>
            <dt className="text-ink3">Dataset version</dt>
            <dd className={`${mono} m-0 min-w-0 text-ink`}>
              {pub.dataset ? pub.dataset.dataset_version : <span className="font-sans text-ink3">Unavailable</span>}
            </dd>
            {evState.rejection_code !== null && (
              <>
                <dt className="text-ink3">Rejection code</dt>
                <dd className={`${mono} m-0 min-w-0 text-caution`}>{evState.rejection_code}</dd>
              </>
            )}
          </dl>
        </Panel>
      </div>
    )
  }

  const id = data.identity
  const eligible = isPublicationEligibleEvidence(data)
  const succeededModels = data.models.filter((m) => m.status === 'success').length

  return (
    <div className="grid min-w-0 gap-4">
      {snapshotNotice}

      <Panel
        title="Retained execution identity"
        description={
          mode === 'mock'
            ? 'Synthetic retained execution record from the offline fixture. Digests check integrity, not cryptographic authenticity.'
            : 'Validated execution identity attached to this exact publication. Digests check integrity, not cryptographic authenticity.'
        }
        actions={
          <div className="flex flex-wrap items-center gap-3">
            <Chip tone={eligible ? 'accent' : 'caution'}>
              {eligible ? 'Models & reconciliation passed' : 'Models & reconciliation incomplete'}
            </Chip>
            {evState.completeness && (
              <Chip tone="neutral">{COMPLETENESS_LABELS[evState.completeness]} evidence</Chip>
            )}
            {onInspect && (
              <button
                type="button"
                onClick={() => onInspect('evidence:publication')}
                className="rounded-[9px] border border-line bg-panel px-2.5 py-1 text-[12.5px] font-medium text-ink2 transition hover:bg-hover hover:text-ink"
              >
                Inspect evidence
              </button>
            )}
          </div>
        }
      >
        <dl className="m-0 grid gap-x-6 gap-y-2 text-[13px] sm:grid-cols-[minmax(0,11.5rem)_minmax(0,1fr)]">
          <dt className="text-ink3">Dataset version</dt>
          <dd className={`${mono} m-0 min-w-0 text-ink`}>{id.dataset_version}</dd>
          <dt className="text-ink3">Source</dt>
          <dd className="m-0 min-w-0 text-ink">{formatDatasetSource(id.source)}</dd>
          <dt className="text-ink3">Batch ID</dt>
          <dd className="num m-0 min-w-0 text-ink">{formatInt(id.batch_id)}</dd>
          <dt className="text-ink3">Invocation ID</dt>
          <dd className={`${mono} m-0 min-w-0 text-ink`}>{id.invocation_id}</dd>
          <dt className="text-ink3">dbt version</dt>
          <dd className="num m-0 min-w-0 text-ink">{id.dbt_version}</dd>
          <dt className="text-ink3">Generated at</dt>
          <dd className="num m-0 min-w-0 text-ink">{id.generated_at}</dd>
          <dt className="text-ink3">Invocation started at</dt>
          <dd className="num m-0 min-w-0 text-ink">{formatNullableText(id.invocation_started_at, 'Not reported')}</dd>
          <dt className="text-ink3">Archive SHA-256</dt>
          <dd className={`${mono} m-0 min-w-0 text-ink2`}>{id.archive_sha256}</dd>
          <dt className="text-ink3">Definitions revision</dt>
          <dd className={`${mono} m-0 min-w-0 text-ink2`}>{id.definitions_revision}</dd>
          <dt className="text-ink3">Inventory digest</dt>
          <dd className={`${mono} m-0 min-w-0 text-ink2`}>{id.inventory_digest}</dd>
          <dt className="text-ink3">Schema version</dt>
          <dd className="font-mono m-0 min-w-0 text-[12.5px] text-ink2">{id.schema_version}</dd>
        </dl>
      </Panel>

      <Panel
        title="Model executions"
        description={
          mode === 'mock'
            ? `Synthetic fixture stand-in: ${formatInt(succeededModels)} of ${formatInt(data.models.length)} declared Silver and Gold models marked succeeded (no live dbt run was executed).`
            : `${formatInt(succeededModels)} of ${formatInt(data.models.length)} declared Silver and Gold models recorded success for this publication.`
        }
      >
        {data.models.length === 0 ? (
          <p className="m-0 text-[13px] text-ink3">No model executions recorded.</p>
        ) : (
          <div role="region" aria-label="Model executions table" tabIndex={0} className="overflow-x-auto">
            <table className="w-full min-w-[38rem] border-collapse">
              <caption className="sr-only">
                {mode === 'mock'
                  ? `Synthetic fixture dbt model executions for ${id.dataset_version}`
                  : `Retained dbt model executions for ${id.dataset_version}`}
              </caption>
              <thead>
                <tr className="border-b border-line">
                  <th scope="col" className={th}>Catalog object</th>
                  <th scope="col" className={th}>Status</th>
                  <th scope="col" className={th}>Completed at</th>
                  <th scope="col" className={th}>Manifest reference</th>
                  {onInspect && <th scope="col" className={th}>Evidence</th>}
                </tr>
              </thead>
              <tbody>
                {data.models.map((m) => (
                  <tr key={m.object_id} className="border-b border-line last:border-0">
                    <th scope="row" className={`${td} font-mono text-[12.5px] font-normal text-ink`}>
                      <a
                        href={`#catalog?object=${encodeURIComponent(m.object_id)}`}
                        className="text-ink transition hover:text-accent hover:underline"
                      >
                        {m.object_id}
                      </a>
                    </th>
                    <td className={td}>
                      <ModelStatusMark status={m.status} />
                    </td>
                    <td className={`${td} num whitespace-nowrap`}>
                      {m.completed_at ?? (
                        <span className="text-ink3">{m.status === 'not_executed' ? 'Not executed' : 'Not recorded'}</span>
                      )}
                    </td>
                    <td className={`${td} font-mono text-[12px] text-ink3`}>
                      {m.evidence_ref ?? <span className="font-sans">Not reported</span>}
                    </td>
                    {onInspect && (
                      <td className={td}>
                        <button
                          type="button"
                          onClick={() => onInspect(`model:${m.object_id}`)}
                          aria-label={`Inspect evidence for ${m.object_id}`}
                          className="rounded-[8px] border border-line bg-panel px-2 py-0.5 text-[12px] font-medium text-ink2 transition hover:bg-hover hover:text-ink"
                        >
                          Inspect
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <Panel
        title="Source reconciliation"
        description={
          mode === 'mock'
            ? 'Synthetic fixture row counts modeling candidate.reconciliation (no live warehouse table was read).'
            : 'Per-file ledger, Bronze, and retained Silver row counts captured from candidate.reconciliation at publication time.'
        }
        actions={
          onInspect && data.reconciliation_totals ? (
            <button
              type="button"
              onClick={() => onInspect('reconciliation:totals')}
              className="rounded-[9px] border border-line bg-panel px-2.5 py-1 text-[12.5px] font-medium text-ink2 transition hover:bg-hover hover:text-ink"
            >
              Inspect totals
            </button>
          ) : undefined
        }
      >
        {data.reconciliation_totals && (
          <dl className="m-0 mb-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-[10px] border border-line bg-panel2 px-3.5 py-2.5">
              <dt className="text-[12px] text-ink3">Reconciled files</dt>
              <dd className="num m-0 mt-0.5 text-[20px] font-medium text-ink">
                {formatInt(data.reconciliation_totals.reconciled_files)}{' '}
                <span className="text-[14px] font-normal text-ink3">/ {formatInt(data.reconciliation_totals.files)}</span>
              </dd>
            </div>
            <div className="rounded-[10px] border border-line bg-panel2 px-3.5 py-2.5">
              <dt className="text-[12px] text-ink3">Ledger rows</dt>
              <dd className="num m-0 mt-0.5 text-[20px] font-medium text-ink">
                {formatInt(data.reconciliation_totals.ledger_rows)}
              </dd>
            </div>
            <div className="rounded-[10px] border border-line bg-panel2 px-3.5 py-2.5">
              <dt className="text-[12px] text-ink3">Bronze rows</dt>
              <dd className="num m-0 mt-0.5 text-[20px] font-medium text-ink">
                {formatInt(data.reconciliation_totals.bronze_rows)}
              </dd>
            </div>
            <div className="rounded-[10px] border border-line bg-panel2 px-3.5 py-2.5">
              <dt className="text-[12px] text-ink3">Retained Silver rows</dt>
              <dd className="num m-0 mt-0.5 text-[20px] font-medium text-ink">
                {formatInt(data.reconciliation_totals.retained_rows)}
              </dd>
            </div>
          </dl>
        )}

        {data.reconciliation.length === 0 ? (
          <p className="m-0 text-[13px] text-ink3">No reconciliation rows recorded.</p>
        ) : (
          <div role="region" aria-label="Source reconciliation table" tabIndex={0} className="overflow-x-auto">
            <table className="w-full min-w-[38rem] border-collapse">
              <caption className="sr-only">
                {mode === 'mock'
                  ? `Synthetic fixture source file reconciliation rows for ${id.dataset_version}`
                  : `Source file reconciliation rows for ${id.dataset_version}`}
              </caption>
              <thead>
                <tr className="border-b border-line">
                  <th scope="col" className={th}>Source file</th>
                  <th scope="col" className={thNum}>Ledger rows</th>
                  <th scope="col" className={thNum}>Bronze rows</th>
                  <th scope="col" className={thNum}>Retained Silver</th>
                  <th scope="col" className={th}>Reconciled</th>
                  {onInspect && <th scope="col" className={th}>Evidence</th>}
                </tr>
              </thead>
              <tbody>
                {data.reconciliation.map((r) => (
                  <tr key={r.source_file} className="border-b border-line last:border-0">
                    <th scope="row" className={`${td} font-mono text-[12.5px] font-normal text-ink`}>
                      {r.source_file}
                    </th>
                    <td className={tdNum}>{formatInt(r.ledger_rows)}</td>
                    <td className={tdNum}>{formatInt(r.bronze_rows)}</td>
                    <td className={tdNum}>{formatInt(r.retained_rows)}</td>
                    <td className={td}>
                      <span
                        className={`inline-flex items-center gap-1.5 whitespace-nowrap text-[13px] font-medium ${
                          r.reconciled ? 'text-positive' : 'text-danger'
                        }`}
                      >
                        <span aria-hidden className="inline-block w-3 text-center font-mono text-[12px] leading-none">
                          {r.reconciled ? '✓' : '✕'}
                        </span>
                        {r.reconciled ? 'Reconciled' : 'Not reconciled'}
                      </span>
                    </td>
                    {onInspect && (
                      <td className={td}>
                        <button
                          type="button"
                          onClick={() => onInspect(`reconciliation:${r.source_file}`)}
                          aria-label={`Inspect reconciliation for ${r.source_file}`}
                          className="rounded-[8px] border border-line bg-panel px-2 py-0.5 text-[12px] font-medium text-ink2 transition hover:bg-hover hover:text-ink"
                        >
                          Inspect
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  )
}
