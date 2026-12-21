import {
  OPERATIONS_DBT_MODEL_STATUSES,
  type OperationsDbtEvidence,
  type OperationsDbtModelStatus,
} from '../api/operations-types'
import { retainedEvidenceEpistemicState } from '../api/operations-validate'
import { formatInt } from '../lib/format'
import {
  COMPLETENESS_LABELS,
  MODEL_STATUS_LABELS,
  OPERATIONS_AVAILABILITY_LABELS,
  describeDbtUnavailability,
  formatDurationWithExact,
} from '../lib/operationsLabels'
import { EpistemicChip } from './EngineeringSummary'
import { Chip, Panel, StateMessage } from './ui'

const mono = 'font-mono text-[12.5px] break-all'

const MODEL_STYLE: Record<OperationsDbtModelStatus, { glyph: string; text: string }> = {
  success: { glyph: '✓', text: 'text-positive' },
  error: { glyph: '!', text: 'text-danger' },
  skipped: { glyph: '»', text: 'text-caution' },
  not_executed: { glyph: '○', text: 'text-caution' },
}

export interface EngineeringDbtEvidenceProps {
  dbtEvidence: OperationsDbtEvidence
  mode: 'mock' | 'real'
  onInspect: (itemId: string) => void
}

export function EngineeringDbtEvidence({ dbtEvidence, mode, onInspect }: EngineeringDbtEvidenceProps) {
  const epistemic = retainedEvidenceEpistemicState(dbtEvidence)
  const lr = dbtEvidence.last_run

  return (
    <Panel
      title="Historical dbt build evidence"
      description={
        mode === 'mock'
          ? `Synthetic fixture stand-in for retained publication dbt evidence (independent from orchestration ledger). ${dbtEvidence.history}`
          : dbtEvidence.history
      }
      actions={
        <div className="flex flex-wrap items-center gap-3">
          <EpistemicChip state={epistemic} />
          <Chip
            tone={dbtEvidence.availability === 'retained' && lr !== null ? 'accent' : 'caution'}
            dashed={lr === null}
          >
            {OPERATIONS_AVAILABILITY_LABELS[dbtEvidence.availability]}
          </Chip>
          <button
            type="button"
            onClick={() => onInspect('dbt_evidence')}
            className="rounded-[9px] border border-line bg-panel px-2.5 py-1 text-[12.5px] font-medium text-ink2 transition hover:bg-hover hover:text-ink"
          >
            Inspect evidence
          </button>
        </div>
      }
    >
      <dl className="m-0 grid gap-x-6 gap-y-2 text-[13px] sm:grid-cols-[minmax(0,11.5rem)_minmax(0,1fr)]">
        <dt className="text-ink3">dbt evidence observed at</dt>
        <dd className="num m-0 min-w-0 break-all font-mono text-[12.5px] text-ink2">{dbtEvidence.observed_at}</dd>
        <dt className="text-ink3">Matched dataset version</dt>
        <dd className={`${mono} m-0 min-w-0 text-ink`}>
          {dbtEvidence.dataset_version ?? <span className="font-sans text-ink3">Withheld / unavailable</span>}
        </dd>
        {lr ? (
          <>
            <dt className="text-ink3">Completeness</dt>
            <dd className="m-0 min-w-0 text-ink">{COMPLETENESS_LABELS[lr.completeness]}</dd>
            <dt className="text-ink3">Build started at</dt>
            <dd className="num m-0 min-w-0 break-all font-mono text-[12.5px] text-ink">{lr.started_at}</dd>
            <dt className="text-ink3">Build recorded at</dt>
            <dd className="num m-0 min-w-0 break-all font-mono text-[12.5px] text-ink">{lr.recorded_at}</dd>
            <dt className="text-ink3">Build duration</dt>
            <dd className="num m-0 min-w-0 text-ink">{formatDurationWithExact(lr.duration_seconds)}</dd>
          </>
        ) : (
          <>
            <dt className="text-ink3">Unavailability reason</dt>
            <dd className="m-0 min-w-0 text-caution">
              {dbtEvidence.reason ? (
                <>
                  {OPERATIONS_AVAILABILITY_LABELS[dbtEvidence.reason]}{' '}
                  <span className="font-mono text-[12px]">({dbtEvidence.reason})</span>
                </>
              ) : (
                'Unavailable'
              )}
            </dd>
          </>
        )}
      </dl>

      {lr ? (
        <div className="mt-4 border-t border-line pt-4">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h3 className="m-0 text-[13px] font-medium text-ink">Recorded dbt model outcomes</h3>
            <span className="text-[12px] text-ink3">
              Historical build record for the current publication only — not live service status
            </span>
          </div>
          <dl className="m-0 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            {OPERATIONS_DBT_MODEL_STATUSES.map((status) => {
              const st = MODEL_STYLE[status]
              return (
                <div key={status} className="rounded-[10px] border border-line bg-panel2 px-3.5 py-2.5">
                  <dt className={`inline-flex items-center gap-1.5 text-[12px] font-medium ${st.text}`}>
                    <span aria-hidden className="inline-block w-3 text-center font-mono text-[12px] leading-none">
                      {st.glyph}
                    </span>
                    {MODEL_STATUS_LABELS[status]}
                  </dt>
                  <dd className="num m-0 mt-1 text-[20px] font-medium text-ink">
                    {formatInt(lr.models[status])}
                  </dd>
                </div>
              )
            })}
          </dl>
        </div>
      ) : (
        <div className="mt-4 border-t border-line pt-4">
          <StateMessage
            compact
            kind="unavailable"
            title={`Historical dbt build unavailable (${OPERATIONS_AVAILABILITY_LABELS[dbtEvidence.availability]})`}
            message={`${describeDbtUnavailability(dbtEvidence.reason)} Unavailable evidence is never read as healthy or as failed.`}
          />
        </div>
      )}
    </Panel>
  )
}
