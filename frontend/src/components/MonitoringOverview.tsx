import type {
  OperationsCopilotState,
  OperationsDatabaseState,
  OperationsEpistemicState,
  OperationsHealth,
  OperationsLabState,
  OperationsOptionalComponentState,
  OperationsPublicationCheckState,
  OperationsReadinessStatus,
} from '../api/operations-types'
import { publicationEpistemicState, readinessPublicationEpistemicState } from '../api/operations-validate'
import {
  COPILOT_STATE_LABELS,
  DATABASE_STATE_LABELS,
  LAB_STATE_LABELS,
  OPTIONAL_COMPONENT_LABELS,
  PUBLICATION_CHECK_LABELS,
  PUBLICATION_REASON_LABELS,
  READINESS_STATUS_LABELS,
  describeCopilotState,
  describeLabState,
  describeReadiness,
  formatDatasetSource,
  formatPublishedAge,
} from '../lib/operationsLabels'
import { OPERATIONS_FIXTURE } from '../mock/operations'
import { EpistemicChip } from './OperationsMarks'
import { ObservationTimestampsPanel } from './OperationsPanels'
import { Panel } from './ui'

const mono = 'font-mono text-[12.5px] break-all'

const READINESS_STYLE: Record<OperationsReadinessStatus, { glyph: string; text: string }> = {
  ready: { glyph: '✓', text: 'text-positive' },
  degraded: { glyph: '!', text: 'text-caution' },
  not_ready: { glyph: '✕', text: 'text-danger' },
}

const DB_STYLE: Record<OperationsDatabaseState, { glyph: string; text: string }> = {
  ok: { glyph: '✓', text: 'text-positive' },
  failed: { glyph: '✕', text: 'text-danger' },
}

const PUB_CHECK_STYLE: Record<OperationsPublicationCheckState, { glyph: string; text: string }> = {
  observed: { glyph: '✓', text: 'text-positive' },
  missing: { glyph: '—', text: 'text-caution' },
  unknown: { glyph: '?', text: 'text-caution' },
}

const OPTIONAL_STYLE: Record<OperationsOptionalComponentState, { glyph: string; text: string }> = {
  loaded: { glyph: '✓', text: 'text-positive' },
  unavailable: { glyph: '—', text: 'text-caution' },
}

const LAB_STYLE: Record<OperationsLabState, { glyph: string; text: string }> = {
  available: { glyph: '✓', text: 'text-positive' },
  stale: { glyph: '!', text: 'text-caution' },
  missing: { glyph: '○', text: 'text-caution' },
  invalid: { glyph: '✕', text: 'text-danger' },
  unobservable: { glyph: '—', text: 'text-ink3' },
}

const COPILOT_STYLE: Record<OperationsCopilotState, { glyph: string; text: string }> = {
  configured: { glyph: '•', text: 'text-ink' },
  not_activated: { glyph: '○', text: 'text-ink3' },
}

function StatusMark({ glyph, text, label }: { glyph: string; text: string; label: string }) {
  return (
    <span className={`inline-flex items-center gap-1.5 whitespace-nowrap text-[13px] font-medium ${text}`}>
      <span aria-hidden className="inline-block w-3 text-center font-mono text-[12px] leading-none">
        {glyph}
      </span>
      {label}
    </span>
  )
}

interface SubsystemCardData {
  id: string
  name: string
  role: string
  glyph: string
  text: string
  label: string
  epistemic: OperationsEpistemicState
  detail: string
  observedAt: string
  href?: string
  hrefLabel?: string
}

export interface MonitoringOverviewProps {
  health: OperationsHealth
  mode: 'mock' | 'real'
  onInspect: (itemId: string) => void
}

export function MonitoringOverview({ health, mode, onInspect }: MonitoringOverviewProps) {
  const r = health.readiness
  const pub = health.publication
  const comp = health.components
  const fixture = mode === 'mock'

  const pubEpistemic = publicationEpistemicState(pub)
  const pubCheckEpistemic = readinessPublicationEpistemicState(r.checks.publication)
  const rStyle = READINESS_STYLE[r.status]

  const subsystems: SubsystemCardData[] = [
    {
      id: 'component:database',
      name: 'Database',
      role: 'Core readiness check',
      ...DB_STYLE[r.checks.database],
      label: DATABASE_STATE_LABELS[r.checks.database],
      epistemic: 'observed',
      detail:
        r.checks.database === 'ok'
          ? 'Read-only PostgreSQL probe succeeded.'
          : 'Read-only PostgreSQL probe failed.',
      observedAt: r.observed_at,
    },
    {
      id: 'component:publication',
      name: 'Published dataset',
      role: 'Core readiness check',
      ...PUB_CHECK_STYLE[r.checks.publication],
      label: PUBLICATION_CHECK_LABELS[r.checks.publication],
      epistemic: pubCheckEpistemic,
      detail:
        r.checks.publication === 'observed'
          ? `Observed ${formatDatasetSource(pub.source!)} publication.`
          : r.checks.publication === 'missing'
            ? 'No published dataset row was observed.'
            : 'Publication state is unknown (database probe failed).',
      observedAt: pub.observed_at,
    },
    {
      id: 'component:catalog',
      name: 'Data Catalog',
      role: 'Optional readiness component',
      ...OPTIONAL_STYLE[comp.catalog],
      label: OPTIONAL_COMPONENT_LABELS[comp.catalog],
      epistemic: comp.catalog === 'loaded' ? 'observed' : 'unavailable',
      detail:
        comp.catalog === 'loaded'
          ? 'Catalog metadata artifact is loaded.'
          : 'Catalog artifact is unavailable; degrades overall readiness.',
      observedAt: comp.observed_at,
      href: '#catalog',
      hrefLabel: 'Open Catalog',
    },
    {
      id: 'component:quality_inventory',
      name: 'Quality inventory',
      role: 'Optional readiness component',
      ...OPTIONAL_STYLE[comp.quality_inventory],
      label: OPTIONAL_COMPONENT_LABELS[comp.quality_inventory],
      epistemic: comp.quality_inventory === 'loaded' ? 'observed' : 'unavailable',
      detail:
        comp.quality_inventory === 'loaded'
          ? 'Quality check inventory is loaded.'
          : 'Quality inventory is unavailable; check counts are withheld.',
      observedAt: comp.observed_at,
      href: comp.quality_inventory === 'loaded' ? '#quality' : undefined,
      hrefLabel: comp.quality_inventory === 'loaded' ? 'Open Quality Center' : undefined,
    },
    {
      id: 'component:forecasting_lab',
      name: 'Forecasting Lab',
      role: 'Auxiliary subsystem',
      ...LAB_STYLE[comp.forecasting_lab],
      label: LAB_STATE_LABELS[comp.forecasting_lab],
      epistemic: comp.forecasting_lab === 'unobservable' ? 'unavailable' : 'observed',
      detail: describeLabState(comp.forecasting_lab),
      observedAt: comp.observed_at,
      href: '#forecasting',
      hrefLabel: 'Open Lab',
    },
    {
      id: 'component:copilot',
      name: 'AI Copilot',
      role: 'Auxiliary subsystem',
      ...COPILOT_STYLE[comp.copilot],
      label: COPILOT_STATE_LABELS[comp.copilot],
      epistemic: 'observed',
      detail: describeCopilotState(comp.copilot),
      observedAt: comp.observed_at,
      href: '#copilot',
      hrefLabel: 'Open Copilot',
    },
  ]

  return (
    <div className="grid gap-4">
      <ObservationTimestampsPanel
        items={[
          { label: 'Response generated', value: health.generated_at },
          { label: 'Readiness & publication', value: r.observed_at },
          { label: 'Heavy cache (lab & quality)', value: comp.observed_at },
          { label: 'Orchestration ledger', value: health.orchestration.observed_at },
        ]}
        legend={health.evidence_legend}
      />

      <div className="grid gap-4 xl:grid-cols-2">
        <Panel
          title="System readiness"
          description={describeReadiness(r)}
          actions={
            <div className="flex flex-wrap items-center gap-3">
              <EpistemicChip state={r.evidence} />
              <button
                type="button"
                onClick={() => onInspect('readiness')}
                className="rounded-[9px] border border-line bg-panel px-2.5 py-1 text-[12.5px] font-medium text-ink2 transition hover:bg-hover hover:text-ink"
              >
                Inspect evidence
              </button>
            </div>
          }
        >
          <div className="rounded-[12px] border border-line bg-panel2 px-4 py-3">
            <p className="m-0 text-[12px] font-medium text-ink3">Overall readiness</p>
            <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
              <span className={`inline-flex items-center gap-2 text-[22px] font-medium tracking-[-0.02em] ${rStyle.text}`}>
                <span aria-hidden className="font-mono text-[18px] leading-none">
                  {rStyle.glyph}
                </span>
                {READINESS_STATUS_LABELS[r.status]}
              </span>
              <span className="num font-mono text-[12px] text-ink3">{r.observed_at}</span>
            </div>
          </div>

          <dl className="m-0 mt-4 grid gap-x-6 gap-y-2 text-[13px] sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)]">
            <dt className="text-ink3">Database check</dt>
            <dd className="m-0 min-w-0">
              <StatusMark {...DB_STYLE[r.checks.database]} label={DATABASE_STATE_LABELS[r.checks.database]} />
            </dd>
            <dt className="text-ink3">Publication check</dt>
            <dd className="m-0 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
              <StatusMark {...PUB_CHECK_STYLE[r.checks.publication]} label={PUBLICATION_CHECK_LABELS[r.checks.publication]} />
              {r.checks.publication === 'missing' && <EpistemicChip state={pubCheckEpistemic} />}
            </dd>
            <dt className="text-ink3">Optional: Catalog</dt>
            <dd className="m-0 min-w-0">
              <StatusMark {...OPTIONAL_STYLE[r.optional.catalog]} label={OPTIONAL_COMPONENT_LABELS[r.optional.catalog]} />
            </dd>
            <dt className="text-ink3">Optional: Quality inventory</dt>
            <dd className="m-0 min-w-0">
              <StatusMark
                {...OPTIONAL_STYLE[r.optional.quality_inventory]}
                label={OPTIONAL_COMPONENT_LABELS[r.optional.quality_inventory]}
              />
            </dd>
          </dl>
        </Panel>

        <Panel
          title="Published dataset"
          description={pub.note}
          actions={
            <div className="flex flex-wrap items-center gap-3">
              <EpistemicChip state={pubEpistemic} />
              <button
                type="button"
                onClick={() => onInspect('publication')}
                className="rounded-[9px] border border-line bg-panel px-2.5 py-1 text-[12.5px] font-medium text-ink2 transition hover:bg-hover hover:text-ink"
              >
                Inspect evidence
              </button>
            </div>
          }
        >
          {pub.evidence === 'observed' ? (
            <dl className="m-0 grid gap-x-6 gap-y-2 text-[13px] sm:grid-cols-[minmax(0,10.5rem)_minmax(0,1fr)]">
              <dt className="text-ink3">Dataset version</dt>
              <dd className={`${mono} m-0 min-w-0 text-ink`}>{pub.dataset_version}</dd>
              <dt className="text-ink3">Source</dt>
              <dd className="m-0 min-w-0 text-ink">{formatDatasetSource(pub.source!)}</dd>
              <dt className="text-ink3">Published at</dt>
              <dd className="num m-0 min-w-0 break-all font-mono text-[12.5px] text-ink">{pub.published_at}</dd>
              <dt className="text-ink3">Published age</dt>
              <dd className="num m-0 min-w-0 text-ink">{formatPublishedAge(pub.published_age_seconds)}</dd>
              <dt className="text-ink3">Historical coverage</dt>
              <dd className="num m-0 min-w-0 text-ink">
                {pub.coverage!.start_date} to {pub.coverage!.end_date}{' '}
                <span className="text-ink3">(historical dataset dates, not operational staleness)</span>
              </dd>
              <dt className="text-ink3">Observed at</dt>
              <dd className="num m-0 min-w-0 break-all font-mono text-[12.5px] text-ink2">{pub.observed_at}</dd>
            </dl>
          ) : (
            <dl className="m-0 grid gap-x-6 gap-y-2 text-[13px] sm:grid-cols-[minmax(0,10.5rem)_minmax(0,1fr)]">
              <dt className="text-ink3">Publication state</dt>
              <dd className="m-0 min-w-0 text-ink">
                {pub.reason ? PUBLICATION_REASON_LABELS[pub.reason] : 'Unavailable'}{' '}
                {pub.reason && <span className="font-mono text-[12px] text-ink3">({pub.reason})</span>}
              </dd>
              <dt className="text-ink3">Dataset identity</dt>
              <dd className="m-0 min-w-0 text-ink3">Unavailable (no published dataset identity observed)</dd>
              <dt className="text-ink3">Observed at</dt>
              <dd className="num m-0 min-w-0 break-all font-mono text-[12.5px] text-ink2">{pub.observed_at}</dd>
            </dl>
          )}

          {fixture && (
            <details className="mt-4 border-t border-line pt-3 text-[12.5px] text-ink2">
              <summary className="cursor-pointer font-medium text-ink">About this fixture</summary>
              <dl className="m-0 mt-2 grid gap-x-6 gap-y-1.5 sm:grid-cols-[minmax(0,10.5rem)_minmax(0,1fr)]">
                <dt className="text-ink3">Fixture provenance</dt>
                <dd className={`${mono} m-0 min-w-0`}>{OPERATIONS_FIXTURE.kind}</dd>
                <dt className="text-ink3">Backend contract commit</dt>
                <dd className={`${mono} m-0 min-w-0`}>{OPERATIONS_FIXTURE.backend_contract_commit}</dd>
                <dt className="text-ink3">Endpoints modeled</dt>
                <dd className={`${mono} m-0 min-w-0`}>{OPERATIONS_FIXTURE.endpoints.join(', ')}</dd>
                <dt className="text-ink3">Live warehouse read</dt>
                <dd className="m-0 min-w-0">No — {OPERATIONS_FIXTURE.note}</dd>
              </dl>
            </details>
          )}
        </Panel>
      </div>

      <Panel
        title="Component health"
        description="Actual contract-reported states across all six DataPilot subsystems. No composite health score is computed, and unavailable or unactivated subsystems are never collapsed into healthy."
      >
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {subsystems.map((sub) => (
            <article
              key={sub.id}
              aria-label={sub.name}
              className="flex min-w-0 flex-col justify-between gap-3 rounded-[12px] border border-line bg-panel2 p-3.5"
            >
              <div>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <h3 className="m-0 text-[14px] font-medium text-ink">{sub.name}</h3>
                    <p className="m-0 text-[11.5px] text-ink3">{sub.role}</p>
                  </div>
                  <StatusMark glyph={sub.glyph} text={sub.text} label={sub.label} />
                </div>
                <p className="m-0 mt-2 text-[12.5px] leading-relaxed text-ink2">{sub.detail}</p>
              </div>

              <div className="border-t border-line pt-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <EpistemicChip state={sub.epistemic} />
                  <div className="flex flex-wrap items-center gap-2">
                    {sub.href && sub.hrefLabel && (
                      <a
                        href={sub.href}
                        className="text-[12px] font-medium text-accent underline-offset-4 hover:underline"
                      >
                        {sub.hrefLabel}
                      </a>
                    )}
                    <button
                      type="button"
                      onClick={() => onInspect(sub.id)}
                      aria-label={`Inspect evidence for ${sub.name}`}
                      className="rounded-[8px] border border-line bg-panel px-2 py-0.5 text-[12px] font-medium text-ink2 transition hover:bg-hover hover:text-ink"
                    >
                      Inspect
                    </button>
                  </div>
                </div>
                <p className="num m-0 mt-1.5 break-all font-mono text-[11px] text-ink3">
                  Observed {sub.observedAt}
                </p>
              </div>
            </article>
          ))}
        </div>
      </Panel>
    </div>
  )
}
