import type {
  QualityAvailability,
  QualityDimension,
  QualityModelStatus,
  QualityStatus,
  QualitySummary as QualitySummaryData,
} from '../api/quality-types'
import { QUALITY_STATUSES } from '../api/quality-types'
import { formatInt } from '../lib/format'
import {
  AVAILABILITY_LABELS,
  COMPLETENESS_LABELS,
  DIMENSION_LABELS,
  INVENTORY_ORIGIN_LABELS,
  MODEL_STATUS_LABELS,
  PUBLICATION_STATE_LABELS,
  STATUS_LABELS,
  describeQualityPosture,
  formatDatasetSource,
  formatFailureRowsSummary,
  shortDigest,
} from '../lib/qualityLabels'
import { QUALITY_FIXTURE } from '../mock/quality'
import type { QualitySnapshotState } from '../state/useQuality'
import { Chip, Panel } from './ui'

const mono = 'font-mono text-[12.5px] break-all'

const STATUS_STYLE: Record<QualityStatus, { glyph: string; text: string; bar: string }> = {
  passed: { glyph: '✓', text: 'text-positive', bar: 'bg-positive' },
  failed: { glyph: '✕', text: 'text-danger', bar: 'bg-danger' },
  errored: { glyph: '!', text: 'text-danger', bar: 'bg-danger' },
  skipped: { glyph: '»', text: 'text-caution', bar: 'bg-caution' },
  not_executed: { glyph: '○', text: 'text-caution', bar: 'bg-caution' },
  unavailable: { glyph: '—', text: 'text-ink3', bar: 'bg-edge' },
}

const MODEL_STATUS_STYLE: Record<QualityModelStatus, { glyph: string; text: string }> = {
  success: { glyph: '✓', text: 'text-positive' },
  error: { glyph: '!', text: 'text-danger' },
  skipped: { glyph: '»', text: 'text-caution' },
  not_executed: { glyph: '○', text: 'text-caution' },
}

/** Status mark pairing a distinct non-color glyph with explicit text so meaning never depends on color alone. */
export function QualityStatusMark({ status, compact }: { status: QualityStatus; compact?: boolean }) {
  const st = STATUS_STYLE[status]
  return (
    <span className={`inline-flex items-center gap-1.5 whitespace-nowrap font-medium ${compact ? 'text-[12px]' : 'text-[13px]'} ${st.text}`}>
      <span aria-hidden className="inline-block w-3 text-center font-mono text-[12px] leading-none">
        {st.glyph}
      </span>
      {STATUS_LABELS[status]}
    </span>
  )
}

export function ModelStatusMark({ status }: { status: QualityModelStatus }) {
  const st = MODEL_STATUS_STYLE[status]
  return (
    <span className={`inline-flex items-center gap-1.5 whitespace-nowrap text-[13px] font-medium ${st.text}`}>
      <span aria-hidden className="inline-block w-3 text-center font-mono text-[12px] leading-none">
        {st.glyph}
      </span>
      {MODEL_STATUS_LABELS[status]}
    </span>
  )
}

function availabilityTone(availability: QualityAvailability): { tone: 'neutral' | 'accent' | 'caution'; dashed?: boolean } {
  switch (availability) {
    case 'retained':
      return { tone: 'accent' }
    case 'not_retained':
    case 'not_installed':
      return { tone: 'neutral', dashed: true }
    case 'unobserved':
    case 'unavailable':
    case 'invalid':
    case 'incompatible':
      return { tone: 'caution', dashed: availability === 'unobserved' }
  }
}

function ProportionBar({
  segments,
  total,
  label,
}: {
  segments: { key: string; count: number; className: string }[]
  total: number
  label: string
}) {
  if (total <= 0) return null
  return (
    <div
      role="img"
      aria-label={label}
      className="flex h-2 w-full overflow-hidden rounded-full bg-sunken"
    >
      {segments
        .filter((s) => s.count > 0)
        .map((s) => (
          <span
            key={s.key}
            style={{ width: `${(s.count / total) * 100}%` }}
            className={`h-full transition-all ${s.className}`}
          />
        ))}
    </div>
  )
}

export function SnapshotConsistencyBanner({
  snapshot,
  onReloadAll,
}: {
  snapshot: QualitySnapshotState
  onReloadAll: () => void
}) {
  if (snapshot.pairs.length === 0 || snapshot.status === 'agreement') return null

  if (snapshot.status === 'disagreement') {
    const first = snapshot.disagreements[0]
    const heading = snapshot.hasPublicationDrift
      ? 'Publication changed between requests'
      : snapshot.hasAvailabilityChange
        ? 'Evidence availability changed between requests'
        : snapshot.hasEvidenceDrift
          ? 'Retained evidence changed between requests'
          : 'Quality inventory changed between requests'
    const detail =
      first?.comparison.status === 'disagreement'
        ? first.comparison.reason
        : 'Loaded responses describe different snapshots.'
    return (
      <div role="alert" className="rounded-[12px] border border-caution bg-cautionsoft/40 px-4 py-3 text-[13px] text-ink">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="m-0 min-w-0 leading-relaxed">
            <strong className="font-medium text-caution">{heading}.</strong> {detail} Cross-endpoint reconciliation totals
            are not merged into the workspace scope; read each loaded panel independently.
          </p>
          <button
            type="button"
            onClick={onReloadAll}
            className="shrink-0 rounded-[9px] bg-panel px-3 py-1.5 text-[12.5px] font-medium text-accent transition hover:bg-hover"
          >
            Reload all
          </button>
        </div>
      </div>
    )
  }

  return (
    <div role="status" className="rounded-[12px] border border-line bg-panel2 px-4 py-2.5 text-[12.5px] text-ink2">
      <p className="m-0 min-w-0 leading-relaxed">
        <strong className="font-medium text-ink">Cross-request snapshot agreement is unknown.</strong> Loaded endpoints do
        not share both a publication timestamp and a retained evidence digest to prove a single publication instance — this
        is expected when evidence is not retained and is not confirmed publication drift.
      </p>
    </div>
  )
}

export interface QualitySummaryProps {
  summary: QualitySummaryData
  mode: 'mock' | 'real'
  activeDimension?: QualityDimension
  activeStatus?: QualityStatus
  onToggleDimension: (dimension: QualityDimension) => void
  onToggleStatus: (status: QualityStatus) => void
  onInspectScope?: () => void
}

export function QualitySummary({
  summary,
  mode,
  activeDimension,
  activeStatus,
  onToggleDimension,
  onToggleStatus,
  onInspectScope,
}: QualitySummaryProps) {
  const pub = summary.publication
  const ev = pub.evidence
  const posture = describeQualityPosture(summary)
  const availChip = availabilityTone(ev.availability)
  const fixture = mode === 'mock'
  const dimensions = Object.keys(summary.by_dimension) as QualityDimension[]

  return (
    <div className="grid gap-4">
      <Panel
        title="Publication evidence"
        description={ev.explanation}
        actions={
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <Chip tone={availChip.tone} dashed={availChip.dashed}>
              {AVAILABILITY_LABELS[ev.availability]}
            </Chip>
            {fixture && <Chip tone="accent" dashed>Fixture only: synthetic execution evidence</Chip>}
          </div>
        }
      >
        {pub.dataset ? (
          <dl className="m-0 grid gap-x-6 gap-y-2 text-[13px] sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)]">
            <dt className="text-ink3">Dataset version</dt>
            <dd className={`${mono} m-0 min-w-0 text-ink`}>{pub.dataset.dataset_version}</dd>
            <dt className="text-ink3">Source</dt>
            <dd className="m-0 min-w-0 text-ink">{formatDatasetSource(pub.dataset.source)}</dd>
            <dt className="text-ink3">Published at</dt>
            <dd className="num m-0 min-w-0 text-ink">
              {pub.dataset.published_at}{' '}
              <span className="text-ink3">
                (coverage {pub.dataset.coverage_start} to {pub.dataset.coverage_end}, end exclusive)
              </span>
            </dd>
            <dt className="text-ink3">Publication state</dt>
            <dd className="m-0 min-w-0 text-ink">{PUBLICATION_STATE_LABELS[pub.state]}</dd>
            <dt className="text-ink3">Evidence completeness</dt>
            <dd className="m-0 min-w-0 text-ink">
              {ev.completeness ? COMPLETENESS_LABELS[ev.completeness] : <span className="text-ink3">Not retained</span>}
            </dd>
            <dt className="text-ink3">Inventory origin</dt>
            <dd className="m-0 min-w-0 text-ink">
              {INVENTORY_ORIGIN_LABELS[summary.inventory_origin]}{' '}
              <span className="font-mono text-[12px] text-ink3">({shortDigest(summary.inventory_digest)})</span>
            </dd>
            {ev.rejection_code !== null && (
              <>
                <dt className="text-ink3">Rejection code</dt>
                <dd className={`${mono} m-0 min-w-0 text-caution`}>{ev.rejection_code}</dd>
              </>
            )}
            {ev.evidence_digest !== null && (
              <>
                <dt className="text-ink3">Evidence digest</dt>
                <dd className={`${mono} m-0 min-w-0 text-ink2`}>{ev.evidence_digest}</dd>
              </>
            )}
            {ev.invocation_id !== null && (
              <>
                <dt className="text-ink3">Invocation ID</dt>
                <dd className={`${mono} m-0 min-w-0 text-ink2`}>{ev.invocation_id}</dd>
              </>
            )}
          </dl>
        ) : (
          <dl className="m-0 grid gap-x-6 gap-y-2 text-[13px] sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)]">
            <dt className="text-ink3">Publication state</dt>
            <dd className="m-0 min-w-0 text-ink">{PUBLICATION_STATE_LABELS[pub.state]}</dd>
            <dt className="text-ink3">Inventory origin</dt>
            <dd className="m-0 min-w-0 text-ink">
              {INVENTORY_ORIGIN_LABELS[summary.inventory_origin]}{' '}
              <span className="font-mono text-[12px] text-ink3">({shortDigest(summary.inventory_digest)})</span>
            </dd>
            <dt className="text-ink3">Dataset identity</dt>
            <dd className="m-0 min-w-0 text-ink3">Unavailable (no published dataset could be observed)</dd>
          </dl>
        )}

        {fixture && (
          <details className="mt-4 border-t border-line pt-3 text-[12.5px] text-ink2">
            <summary className="cursor-pointer font-medium text-ink">About this fixture</summary>
            <dl className="m-0 mt-2 grid gap-x-6 gap-y-1.5 sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)]">
              <dt className="text-ink3">Inventory artifact</dt>
              <dd className={`${mono} m-0 min-w-0`}>
                {QUALITY_FIXTURE.source_path} @ {QUALITY_FIXTURE.source_commit}
              </dd>
              <dt className="text-ink3">Inventory digest</dt>
              <dd className={`${mono} m-0 min-w-0`}>{QUALITY_FIXTURE.inventory_digest}</dd>
              <dt className="text-ink3">Execution evidence</dt>
              <dd className="m-0 min-w-0">
                Synthetic fixture scenarios only. No live Olist warehouse execution was read.
              </dd>
            </dl>
          </details>
        )}
      </Panel>

      <Panel
        title="Quality overview"
        description={posture.detail}
        actions={
          <div className="flex flex-wrap items-center gap-3">
            <Chip tone={posture.allPassed ? 'accent' : posture.retained ? 'caution' : 'neutral'} dashed={!posture.retained}>
              {posture.label}
            </Chip>
            {onInspectScope && (
              <button
                type="button"
                onClick={onInspectScope}
                className="rounded-[9px] border border-line bg-panel px-2.5 py-1 text-[12.5px] font-medium text-ink2 transition hover:bg-hover hover:text-ink"
              >
                Inspect evidence
              </button>
            )}
          </div>
        }
      >
        <div className="grid gap-3 sm:grid-cols-3">
          <div className="rounded-[12px] border border-line bg-panel2 px-4 py-3">
            <p className="m-0 text-[12px] font-medium text-ink3">Executed vs declared</p>
            <p className="num display m-0 mt-1 text-[26px] text-ink">
              {formatInt(summary.coverage.executed)}{' '}
              <span className="text-[16px] font-normal text-ink3">/ {formatInt(summary.coverage.declared)}</span>
            </p>
            <p className="m-0 mt-1 text-[12px] text-ink3">Passed, failed, or errored checks</p>
          </div>

          <div className="rounded-[12px] border border-line bg-panel2 px-4 py-3">
            <p className="m-0 text-[12px] font-medium text-ink3">Passed checks</p>
            <p className="num display m-0 mt-1 text-[26px] text-ink">
              {formatInt(summary.by_status.passed)}{' '}
              <span className="text-[16px] font-normal text-ink3">/ {formatInt(summary.declared)}</span>
            </p>
            <p className="m-0 mt-1 text-[12px] text-ink3">
              {summary.by_status.unavailable > 0
                ? `${formatInt(summary.by_status.unavailable)} unavailable (never counted as passing)`
                : 'Explicit counts; no composite score'}
            </p>
          </div>

          <div className="rounded-[12px] border border-line bg-panel2 px-4 py-3">
            <p className="m-0 text-[12px] font-medium text-ink3">Reported failure rows</p>
            <p className="num m-0 mt-1 text-[18px] font-medium leading-snug text-ink">
              {formatFailureRowsSummary(summary.failure_rows)}
            </p>
            <p className="m-0 mt-1 text-[12px] leading-relaxed text-ink3">{summary.failure_rows.note}</p>
          </div>
        </div>

        <div className="mt-5">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h3 className="m-0 text-[13px] font-medium text-ink">Status breakdown</h3>
            <span className="text-[12px] text-ink3">Select a status to filter checks</span>
          </div>
          <ProportionBar
            total={summary.declared}
            label={`Status breakdown of ${summary.declared} declared checks: ${QUALITY_STATUSES.map((s) => `${STATUS_LABELS[s]} ${summary.by_status[s]}`).join(', ')}`}
            segments={QUALITY_STATUSES.map((s) => ({
              key: s,
              count: summary.by_status[s],
              className: STATUS_STYLE[s].bar,
            }))}
          />
          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
            {QUALITY_STATUSES.map((status) => {
              const count = summary.by_status[status]
              const selected = activeStatus === status
              return (
                <button
                  key={status}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => onToggleStatus(status)}
                  className={`flex flex-col items-start gap-1 rounded-[10px] border px-3 py-2 text-left transition ${
                    selected
                      ? 'border-accent bg-accentsoft/60 text-ink'
                      : 'border-line bg-panel hover:bg-hover'
                  }`}
                >
                  <QualityStatusMark status={status} compact />
                  <span className="num text-[18px] font-medium text-ink">{formatInt(count)}</span>
                </button>
              )
            })}
          </div>
          <details className="mt-3 text-[12.5px] text-ink2">
            <summary className="cursor-pointer text-ink3 hover:text-ink">Status definitions</summary>
            <dl className="m-0 mt-2 grid gap-x-6 gap-y-1 sm:grid-cols-[auto_minmax(0,1fr)]">
              {QUALITY_STATUSES.map((status) => (
                <div key={status} className="contents">
                  <dt className="font-medium text-ink">{STATUS_LABELS[status]}</dt>
                  <dd className="m-0 text-ink3">{summary.legend[status]}</dd>
                </div>
              ))}
            </dl>
          </details>
        </div>

        <div className="mt-5 border-t border-line pt-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h3 className="m-0 text-[13px] font-medium text-ink">By dimension</h3>
            <span className="text-[12px] text-ink3">Select a dimension to filter checks</span>
          </div>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,16rem),1fr))] gap-2">
            {dimensions.map((dim) => {
              const c = summary.by_dimension[dim]
              if (!c) return null
              const selected = activeDimension === dim
              const attention = c.failed + c.errored
              const other = c.skipped + c.not_executed
              return (
                <button
                  key={dim}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => onToggleDimension(dim)}
                  className={`flex min-w-0 flex-col gap-2 rounded-[10px] border px-3.5 py-2.5 text-left transition ${
                    selected
                      ? 'border-accent bg-accentsoft/60'
                      : 'border-line bg-panel hover:bg-hover'
                  }`}
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                    <span className="text-[13px] font-medium text-ink">{DIMENSION_LABELS[dim]}</span>
                    <span className="num shrink-0 text-[12.5px] text-ink2">
                      {formatInt(c.passed)} / {formatInt(c.declared)} passed
                    </span>
                  </div>
                  <ProportionBar
                    total={c.declared}
                    label={`${DIMENSION_LABELS[dim]}: ${c.passed} passed, ${attention} failed or errored, ${other} skipped or not executed, ${c.unavailable} unavailable of ${c.declared}`}
                    segments={[
                      { key: 'passed', count: c.passed, className: 'bg-positive' },
                      { key: 'attention', count: attention, className: 'bg-danger' },
                      { key: 'other', count: other, className: 'bg-caution' },
                      { key: 'unavailable', count: c.unavailable, className: 'bg-edge' },
                    ]}
                  />
                  <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11.5px] text-ink3">
                    {attention > 0 && <span className="font-medium text-danger">{formatInt(attention)} failed/errored</span>}
                    {other > 0 && <span className="font-medium text-caution">{formatInt(other)} skipped/not executed</span>}
                    {c.unavailable > 0 && <span>{formatInt(c.unavailable)} unavailable</span>}
                    {attention === 0 && other === 0 && c.unavailable === 0 && (
                      <span className="text-positive">All {formatInt(c.declared)} passed</span>
                    )}
                  </div>
                </button>
              )
            })}
          </div>
        </div>
      </Panel>
    </div>
  )
}
