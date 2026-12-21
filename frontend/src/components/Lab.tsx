import { lazy, Suspense, useMemo, useState, type ReactNode } from 'react'
import type { ApiError } from '../api/errors'
import { LAB_MODELS, type LabBacktest, type LabComparison, type LabModel, type LabSplit } from '../api/lab-types'
import { addDays, longDate } from '../lib/dates'
import { UNAVAILABLE } from '../lib/format'
import { coverageStats } from '../lib/labChart'
import { cfgText, labEvidence, short } from '../lib/labEvidence'
import { NAMES, WARNING_SHORT, WARNINGS } from '../lib/labText'
import { useEvidence, useEvidenceSource } from '../state/evidence'
import type { Lab } from '../state/useLab'
import { Inspector } from './LabInspector'
import { ForecastCanvas } from './LabForecast'
import { BelowTarget, belowTarget, coverageText, ModelMatrix } from './LabMatrix'
import { ChartSkeleton, Chip, Icons, Segmented, Skeleton, StateMessage, type StateKind } from './ui'

export { belowTarget }

const SPLITS: { value: LabSplit; label: string }[] = [{ value: 'validation', label: 'Validation' }, { value: 'exploratory_tail', label: 'Exploratory tail' }]
const num = (v: number | null, digits = 1) => (v === null ? UNAVAILABLE : v.toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: digits }))
const pct = (v: number | null) => (v === null ? UNAVAILABLE : `${num(v)}%`)
const surface = 'surface rounded-[14px]'

export function labError(e: ApiError): { kind: StateKind; title: string; message: string } {
  if (e.code === 'SNAPSHOT_CHANGED') return { kind: 'unavailable', title: 'The Forecasting Lab run changed', message: 'The run was republished repeatedly while loading. Try again in a moment.' }
  if (e.code === 'BAD_RESPONSE') return { kind: 'error', title: 'Unexpected Forecasting Lab data', message: e.message }
  if (e.unavailable) return { kind: 'unavailable', title: 'Forecasting Lab is unavailable', message: e.code === 'NETWORK_ERROR' ? 'The DataPilot API could not be reached. Check that it is running, then try again.' : 'No validated Lab run is available right now. This is usually temporary.' }
  return { kind: 'error', title: 'Something went wrong', message: e.message }
}
const failure = (e: ApiError, retry: () => void, compact?: boolean) => <StateMessage {...labError(e)} requestId={e.requestId} onRetry={retry} compact={compact} />

/** Mirrors the loaded page: header, notice line, the model readout beside the chart, then the matrix rows. */
export function LabSkeleton() {
  return (
    <div role="status" aria-busy="true" aria-label="Loading Forecasting Lab" className="mt-4">
      <Skeleton className="h-9 w-full rounded-[12px]" />
      <div className={`${surface} mt-4 grid gap-6 p-5 md:grid-cols-[260px_minmax(0,1fr)]`}>
        <div><Skeleton className="h-6 w-40" /><Skeleton className="mt-5 h-12 w-36" /><Skeleton className="mt-3 h-3 w-48" />{Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="mt-4 h-8 w-full" />)}</div>
        <div><Skeleton className="h-5 w-48" /><Skeleton className="mt-4 h-52 w-full" /><Skeleton className="mt-3 h-14 w-full" /></div>
      </div>
      <div className={`${surface} mt-4 p-5`}><Skeleton className="h-5 w-44" />{Array.from({ length: 7 }, (_, i) => <Skeleton key={i} className="mt-3 h-8 w-full" />)}</div>
    </div>
  )
}

function Notice({ c, split }: { c: LabComparison; split: LabSplit }) {
  const stats = coverageStats(c)
  const collapse = stats.tailChangePct !== null && stats.tailChangePct < -30
  const { inspect } = useEvidence()
  return (
    <section aria-label="Historical-only notice" className="surface mt-1.5 rounded-[12px] px-3.5 py-1.5 text-[13px]">
      <details className="group">
        <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1 rounded-md py-0.5 [&::-webkit-details-marker]:hidden">
          <span className="flex items-center gap-1.5 font-medium text-ink"><span className="text-ink3 transition-transform group-open:rotate-90">{Icons.arrow}</span>Historical evaluation only</span>
          {c.identity.warnings.filter((w) => w !== 'historical_only').map((w) => (
            <span key={w} className={`inline-flex items-center gap-1.5 text-ink2 ${w === 'undercoverage' ? 'font-medium text-ink' : ''}`}>
              <span aria-hidden className={`size-1.5 rounded-full ${w === 'undercoverage' || w === 'coverage_shift' ? 'bg-caution' : 'bg-ink3'}`} />{WARNING_SHORT[w]}
            </span>
          ))}
        </summary>
        <ul className="m-0 mt-2 grid list-disc gap-1 pb-1 pl-5 leading-relaxed text-ink2">
          {c.identity.warnings.map((w) => <li key={w}>{WARNINGS[w]}</li>)}
        </ul>
        <button type="button" onClick={() => inspect('limitations')} className="mb-1 rounded-md py-1 text-[13px] font-medium text-accent hover:underline">Show limitations as evidence</button>
      </details>
      {(collapse || split === 'exploratory_tail') && (
        <p className="m-0 flex gap-2 border-t border-line pb-0.5 pt-2 leading-relaxed text-ink2">
          <span aria-hidden className="mt-1.5 size-1.5 shrink-0 rounded-full bg-caution" />
          <span>
            {collapse && <><span className="font-medium text-ink">Exploratory tail volume collapse.</span> The final eight weeks hold {stats.tailOrders.toLocaleString('en-US')} orders, {Math.abs(stats.tailChangePct!).toFixed(0)}% fewer than the eight before. Its cause is not established. </>}
            {split === 'exploratory_tail' && WARNINGS.known_tail}
          </span>
        </p>
      )}
    </section>
  )
}

function ScopeBar({ c, lab, mock, synthetic }: { c: LabComparison; lab: Lab; mock: boolean; synthetic: boolean }) {
  const [copied, setCopied] = useState(false)
  const id = c.identity
  const chip = 'inline-flex h-7 items-center gap-1 rounded-[8px] bg-accentsoft pl-2.5 pr-1 text-xs font-medium text-ink'
  const clear = 'grid size-5 place-items-center rounded-[6px] text-ink2 hover:bg-hover hover:text-ink [&_svg]:size-3.5'
  return (
    <div className="surface mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-[12px] px-3.5 py-1.5">
      <p className="num m-0 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-ink3 [overflow-wrap:anywhere]">
        <span aria-hidden className="prov" data-kind={mock ? 'mock' : 'api'} />
        <span className="text-ink2">{mock ? 'Mock API' : 'DataPilot API'}</span>
        <span>Run <span className="text-ink2" title={id.run_id}>{short(id.run_id)}</span></span>
        <span>Dataset <span className="text-ink2" title={id.dataset_version}>{id.dataset_version.length > 28 ? short(id.dataset_version) : id.dataset_version}</span></span>
        <span>{id.benchmark}</span>
        {synthetic ? <span className="font-medium text-accent">Synthetic fixture, stand-in forecasts</span> : <span>Olist source</span>}
      </p>
      <div className="ml-auto flex flex-wrap items-center gap-2">
        {lab.fold !== null && <span className={chip}>Fold {lab.fold + 1}<button type="button" aria-label={`Clear fold ${lab.fold + 1}`} onClick={() => lab.setFold(null)} className={clear}>{Icons.close}</button></span>}
        {lab.lead !== null && <span className={chip}>{lab.lead} {lab.lead === 1 ? 'week' : 'weeks'} ahead<button type="button" aria-label="Clear lead" onClick={() => lab.setLead(null)} className={clear}>{Icons.close}</button></span>}
        <button type="button" onClick={() => navigator.clipboard?.writeText(window.location.href).then(() => setCopied(true), () => setCopied(false))} onBlur={() => setCopied(false)}
          className="h-7 rounded-[8px] px-2.5 text-xs font-medium text-ink2 transition hover:bg-hover hover:text-ink">{copied ? 'Link copied' : 'Copy link to this view'}</button>
        <span className="sr-only" aria-live="polite">{copied ? 'Link to this view copied' : ''}</span>
      </div>
      {lab.previousRun && (
        <p role="status" className="m-0 w-full border-t border-line pt-2 text-xs text-ink2">
          <span className="font-medium text-caution">Run changed during this session.</span> The published run was {short(lab.previousRun)}. Every figure on this page now belongs to {short(id.run_id)}.
        </p>
      )}
    </div>
  )
}

function Readout({ c, lab, bt, onModel, onInspect, inspected }: { c: LabComparison; lab: Lab; bt: LabBacktest | undefined; onModel: (m: LabModel) => void; onInspect: (id: string) => void; inspected?: string }) {
  const model = lab.model!, split = lab.split
  const rows = c[split].models
  const rank = rows.findIndex((r) => r.model === model) + 1
  const p = rows[rank - 1].pooled, naive = rows.find((r) => r.model === 'naive')!.pooled
  const folds = c[split].fold_count
  const hits = p.coverage === null ? 0 : Math.round(p.coverage * p.interval_n)
  const f = bt && lab.fold !== null ? bt.folds[lab.fold] : undefined
  const at = lab.lead !== null ? rows[rank - 1].by_lead[lab.lead - 1] : undefined
  const where = split === 'validation' ? 'on these past validation weeks' : 'on the known tail, which never selects a model'
  return (
    <div className={`relative min-w-0 ${inspected === `model:${model}` ? 'pl-3 before:absolute before:inset-y-0 before:left-0 before:w-[3px] before:rounded-full before:bg-accent' : ''}`}>
      <label className="block min-w-0">
          <span className="sr-only">Model</span>
          <select value={model} onChange={(e) => onModel(e.target.value as LabModel)} aria-label="Model" className="h-9 w-full min-w-0 rounded-lg border border-line bg-panel pl-2 pr-7 text-[16px] font-medium tracking-[-0.02em] text-ink">
            {LAB_MODELS.map((m) => <option key={m} value={m}>{NAMES[m]}</option>)}
          </select>
      </label>
      <div className="mt-3 flex flex-wrap items-end justify-between gap-x-3 gap-y-1">
        <p className="m-0 flex items-baseline gap-1.5"><span className="num display text-[44px] text-ink">{num(p.mae)}</span><span className="text-[13px] font-medium text-ink3">MAE</span></p>
        {model === c.identity.selected
          ? <span className="inline-flex items-center gap-1 text-xs font-medium text-positive"><svg aria-hidden width="12" height="12" viewBox="0 0 12 12"><path d="M2.5 6.2l2.3 2.3 4.7-5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>Validation winner</span>
          : <span className="text-xs text-ink3">{split === 'validation' ? `Rank ${rank} of 7` : `Validation order ${rank} of 7`}</span>}
      </div>
      <p className="num m-0 mt-1 text-xs text-ink3">Orders per week, {p.n} target weeks ({folds} {folds === 1 ? 'fold' : 'folds'} of 8)</p>
      <p className="m-0 mt-2 text-[13px] leading-snug text-ink2">
        {model === 'naive' ? 'Naive repeats the last observed week. It is the baseline every skill score compares against.'
          : p.skill === null ? 'Skill is undefined: naive made no error.'
            : <><span className={`font-medium ${p.skill > 0 ? 'text-positive' : 'text-caution'}`}>{num(Math.abs(p.skill) * 100)}% {p.skill >= 0 ? 'lower' : 'higher'} MAE</span> than naive ({num(naive.mae)}) {where}. Not evidence of future accuracy.</>}
      </p>
      <dl className="m-0 mt-3 grid grid-cols-[auto_auto_auto] justify-between gap-2 border-t border-line pt-2.5">
        {([['RMSE', num(p.rmse)], ['WAPE', pct(p.wape_pct)], ['Mean width', num(p.mean_width)]] as const).map(([k, v]) => (
          <div key={k} className="min-w-0"><dt className="whitespace-nowrap text-xs text-ink3">{k}</dt><dd className={`num m-0 mt-0.5 text-[17px] font-medium ${v === UNAVAILABLE ? 'text-[13px] text-ink3' : ''}`}>{v}</dd></div>
        ))}
      </dl>
      <div className="mt-3 border-t border-line pt-2.5">
        <p className="m-0 flex items-baseline justify-between gap-3 text-[13px]"><span className="text-ink2">80% interval coverage</span><span className="num font-medium">{p.coverage === null ? 'No bands' : coverageText(p.coverage)}</span></p>
        {p.coverage !== null && (
          <div aria-hidden className="relative mt-2 h-2 rounded-full bg-sunken">
            <div className="h-full rounded-full bg-accent" style={{ width: `${p.coverage * 100}%` }} />
            <div className="absolute -inset-y-1 w-0.5 rounded-full bg-ink" style={{ left: 'calc(80% - 1px)' }} title="80% target" />
          </div>
        )}
        <p className="num m-0 mt-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs text-ink3">
          <span>{p.coverage === null ? 'Bands need four earlier folds' : `${hits} of ${p.interval_n} weeks inside, target 80%`}</span>
          {belowTarget(p.coverage) && <BelowTarget />}
        </p>
      </div>
      {(f || at) && (
        <dl aria-label="Your selection" className="m-0 mt-3 grid gap-1 rounded-lg bg-sunken px-3 py-2 text-xs">
          {f && <div className="flex justify-between gap-3"><dt className="whitespace-nowrap text-ink3">Fold {lab.fold! + 1}</dt><dd className="num m-0 text-right text-ink">MAE {num(f.metrics.mae)}, {f.metrics.coverage === null ? 'no bands' : `${Math.round(f.metrics.coverage * f.metrics.interval_n)} of ${f.metrics.interval_n} inside`}</dd></div>}
          {at && <div className="flex justify-between gap-3"><dt className="whitespace-nowrap text-ink3">{lab.lead} {lab.lead === 1 ? 'week' : 'weeks'} ahead</dt><dd className="num m-0 text-right text-ink">MAE {num(at.mae)}, {at.coverage === null ? 'no bands' : `${Math.round(at.coverage * at.interval_n)} of ${at.interval_n} inside`}</dd></div>}
        </dl>
      )}
      <button type="button" onClick={() => onInspect(`model:${model}`)} className="mt-1.5 inline-flex items-center gap-1 rounded-md py-1 text-[13px] font-medium text-accent hover:underline">Model evidence<span className="[&_svg]:size-3.5">{Icons.arrow}</span></button>
    </div>
  )
}

function Folds({ b, fold }: { b: LabBacktest; fold: number | null }) {
  const th = 'whitespace-nowrap px-3 py-2 text-right text-xs font-medium text-ink3 first:text-left'
  const td = 'num whitespace-nowrap px-3 py-2 text-right text-[13px] first:text-left'
  return (
    <div role="region" aria-label={`${NAMES[b.model]} folds`} tabIndex={0} className="overflow-x-auto rounded-lg">
      <table className="w-full border-collapse">
        <caption className="sr-only">{NAMES[b.model]} folds on {b.split === 'validation' ? 'validation' : 'the exploratory tail'}</caption>
        <thead>
          <tr className="border-b border-line">
            {['Fold', 'Cutoff', 'Train weeks', 'Configuration', 'MAE', 'WAPE', 'Skill', 'Coverage', 'Calibration folds'].map((h) => <th key={h} scope="col" className={th}>{h}</th>)}
          </tr>
        </thead>
        <tbody>
          {b.folds.map((f, i) => (
            <tr key={f.cutoff} aria-current={fold === i ? 'true' : undefined} className={`border-b border-line last:border-0 ${fold === i ? 'bg-accentsoft/60' : ''}`}>
              <th scope="row" className={`${td} font-medium`}>{i + 1}</th>
              <td className={td}>{longDate(f.cutoff)}</td><td className={td}>{f.train_weeks}</td><td className={`${td} text-ink2`}>{cfgText(f.config)}</td><td className={td}>{num(f.metrics.mae)}</td>
              <td className={td}>{pct(f.metrics.wape_pct)}</td><td className={td}>{f.metrics.skill === null ? UNAVAILABLE : num(f.metrics.skill, 2)}</td>
              <td className={td}>{f.metrics.interval_n === 0 ? 'No bands yet' : `${coverageText(f.metrics.coverage)} of ${f.metrics.interval_n}`}</td><td className={td}>{f.calibration_n}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// Supporting charts load in their own chunk, and only when their section is opened.
const LeadChart = lazy(() => import('./LabCharts').then((m) => ({ default: m.LeadChart })))
const VolumeChart = lazy(() => import('./LabCharts').then((m) => ({ default: m.VolumeChart })))
const SensitivityChart = lazy(() => import('./LabCharts').then((m) => ({ default: m.SensitivityChart })))
const RuntimeChart = lazy(() => import('./LabCharts').then((m) => ({ default: m.RuntimeChart })))
const Lazy = ({ children, height }: { children: ReactNode; height?: string }) => <Suspense fallback={<ChartSkeleton single height={height} />}>{children}</Suspense>

/** A collapsed section of supporting analysis. Its content mounts only while open, so closed charts cost nothing. */
function Section({ title, hint, children }: { title: string; hint: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)} className="group border-b border-line last:border-0">
      <summary className="flex cursor-pointer list-none flex-wrap items-baseline gap-x-3 gap-y-0.5 rounded-lg px-1 py-3.5 hover:bg-hover [&::-webkit-details-marker]:hidden">
        <span className="flex items-center gap-1.5 text-[15px] font-medium"><span aria-hidden className="text-ink3 transition-transform group-open:rotate-90">{Icons.arrow}</span>{title}</span>
        <span className="text-[13px] text-ink3">{hint}</span>
      </summary>
      {open && <div className="px-1 pb-6 pt-1">{children}</div>}
    </details>
  )
}

function Identity({ c }: { c: LabComparison }) {
  const i = c.identity
  const rows: [string, string][] = [
    ['Benchmark', i.benchmark], ['Source', i.source], ['Dataset version', i.dataset_version], ['Run ID', i.run_id], ['Revision', i.revision_sha256],
    ['Horizon', `${i.horizon_weeks} weeks`], ['Validation winner', NAMES[i.selected]], ['Weekly history', `${c.weekly_actuals.length} weeks from ${longDate(c.weekly_actuals[0].week_start)}`],
    ['Validation folds', String(c.validation.fold_count)],
  ]
  return (
    <dl className="m-0 grid grid-cols-1 gap-px overflow-hidden rounded-[12px] border border-line bg-line sm:grid-cols-2 lg:grid-cols-3">
      {rows.map(([k, v]) => (
        <div key={k} className="min-w-0 bg-panel px-4 py-2.5">
          <dt className="text-xs text-ink3">{k}</dt>
          <dd className="num m-0 mt-0.5 text-[13px] font-medium [overflow-wrap:anywhere]">{v}</dd>
        </div>
      ))}
    </dl>
  )
}

function Volume({ c }: { c: LabComparison }) {
  const stats = coverageStats(c)
  const cells: [string, string, string][] = [
    ['Weeks evaluated', String(stats.weeks), `${longDate(stats.firstWeek)} to the week of ${longDate(stats.lastWeek)}`],
    ['Zero-order weeks', String(stats.zeroWeeks), stats.zeroWeeks ? 'kept in every score' : 'none in this history'],
    ['Weeks under 7 active days', String(stats.thinWeeks), 'had orders, but not on every day'],
    ['Excluded edge orders', String(stats.leadingOrders + stats.trailingOrders), `${stats.leadingOrders} before and ${stats.trailingOrders} after the first and last whole weeks`],
  ]
  return (
    <>
      <dl className="m-0 mb-6 grid grid-cols-2 gap-2 lg:grid-cols-4">
        {cells.map(([k, v, note]) => <div key={k} className="surface rounded-[12px] px-4 py-3"><dt className="text-[13px] font-medium text-ink3">{k}</dt><dd className="m-0 mt-1"><p className="num m-0 text-[22px] font-medium">{v}</p><p className="m-0 mt-0.5 text-xs text-ink3">{note}</p></dd></div>)}
      </dl>
      <Lazy><VolumeChart cmp={c} /></Lazy>
      <p className="m-0 mt-5 max-w-[72ch] text-[13px] leading-relaxed text-ink2">
        <span className="font-medium text-ink">{stats.tailChangePct !== null && stats.tailChangePct < -30 ? 'Exploratory tail volume collapse. ' : 'Exploratory tail volume. '}</span>
        {stats.tailChangePct === null ? 'The eight weeks before the tail had no orders, so no comparison is possible.' : `The final eight weeks hold ${stats.tailOrders.toLocaleString('en-US')} orders, ${Math.abs(stats.tailChangePct).toFixed(0)}% ${stats.tailChangePct < 0 ? 'below' : 'above'} the ${stats.priorOrders.toLocaleString('en-US')} in the eight weeks before.`}
        {' '}Averages are {Math.round(stats.tailMean).toLocaleString('en-US')} orders per week in the tail against {Math.round(stats.validationMean).toLocaleString('en-US')} across validation. This experiment records that the volume changed. It does not establish why.
      </p>
      <p className="m-0 mt-2 max-w-[72ch] text-xs leading-relaxed text-ink3">Recorded coverage runs from {longDate(c.diagnostics.coverage_start)} to {longDate(addDays(c.diagnostics.coverage_end, -1))}. Partial calendar weeks at both ends are excluded from the weekly series.</p>
    </>
  )
}

/** The evidence subject that matches a selection: a week, a fold, a lead of the model, or the model itself. */
const subject = (model: LabModel, fold: number | null, lead: number | null) =>
  fold !== null && lead !== null ? `week:${fold}:${lead}` : fold !== null ? `fold:${fold}` : lead !== null ? `cell:${model}:${lead}` : `model:${model}`

export function LabView({ lab, synthetic: mock }: { lab: Lab; synthetic: boolean }) {
  const c = lab.comparison.data
  const { split, model, fold, lead } = lab
  const bt = lab.backtest
  const ev = useEvidence()
  const synthetic = mock || c?.identity.source === 'synthetic'
  const { data: btData, error: btError } = bt
  const source = useMemo(
    () => (c && model ? labEvidence({ cmp: c, split, model, backtest: { data: btData, error: btError }, provenance: mock ? 'mock' : 'api', previousRun: lab.previousRun }) : undefined),
    [c, split, model, btData, btError, mock, lab.previousRun],
  )
  useEvidenceSource(source)
  const inspected = ev.open ? ev.selectedId : undefined
  // Selecting follows the evidence subject without opening the panel; only an explicit "evidence" action opens it, so a
  // selection never throws a modal sheet over the chart it just changed.
  const follow = (m: LabModel, f: number | null, l: number | null) => ev.inspect(subject(m, f, l), false)
  const show = (id: string) => ev.inspect(id, true)
  const s = c?.[split]
  const chartTitle = <h2 className="m-0 text-[17px] font-medium tracking-[-0.02em]">Historical forecasts</h2>
  const chartHint = <p className="m-0 ml-auto text-xs text-ink3">{split === 'validation' ? 'Validation folds, used for selection' : 'Exploratory tail, never selects a model'}</p>
  const jump = (id: string) => document.getElementById(id)?.focus()
  const skip = 'rounded-lg px-3 py-1.5 text-[13px] font-medium text-ink hover:bg-hover'

  return (
    <>
      {c && s && (
        // Reached by the first Tab after "Skip to content". It stays out of sight until focused, then floats above the page so nothing shifts.
        <nav aria-label="Lab shortcuts" className="sr-only z-[60] flex gap-1 rounded-[12px] border border-line bg-panel p-1 shadow-[var(--shadow)] focus-within:not-sr-only focus-within:fixed focus-within:left-3 focus-within:top-3">
          {btData && !btError && <button type="button" onClick={() => jump('lab-chart')} className={skip}>Skip to forecast chart</button>}
          <button type="button" onClick={() => jump('lab-matrix')} className={skip}>Skip to model comparison</button>
        </nav>
      )}
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <h1 className="m-0 text-[26px] font-medium leading-[1.15] tracking-[-0.035em] md:text-[30px]">Forecasting Lab</h1>
          <p className="m-0 mt-1 text-[13px] text-ink2">
            {s ? `Weekly orders placed, ${longDate(s.start_date)} to ${longDate(addDays(s.end_date, -1))}. Backtests of past weeks, not a forecast.` : 'Seven models compared on past weeks of orders. A historical experiment, not a forecast of future demand.'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {synthetic && !c && <Chip tone="accent">Synthetic fixture, stand-in forecasts</Chip>}
          {c && <Segmented label="Split" value={split} options={SPLITS} onChange={lab.setSplit} />}
          {c && <button type="button" onClick={() => show('scope')} className="surface inline-flex h-9 items-center gap-1.5 rounded-[10px] px-3 text-[13px] font-medium text-ink2 transition hover:border-edge hover:text-ink">{Icons.panel}Run evidence</button>}
        </div>
      </div>

      {!c && lab.comparison.error ? (
        <section aria-label="Experiment" className={`${surface} mt-5 p-5`}>{failure(lab.comparison.error, lab.retry)}</section>
      ) : !c || !model || !s ? (
        <LabSkeleton />
      ) : (
        <>
          <ScopeBar c={c} lab={lab} mock={mock} synthetic={synthetic} />
          <Notice c={c} split={split} />

          <section aria-label="Model and historical forecasts" className={`${surface} @container mt-2`}>
            <div className="grid @2xl:grid-cols-[244px_minmax(0,1fr)] @4xl:grid-cols-[264px_minmax(0,1fr)]">
              <div className="border-b border-line p-4 @2xl:border-b-0 @2xl:border-r">
                <Readout c={c} lab={lab} bt={btData} inspected={inspected} onInspect={show} onModel={(m) => { lab.setModel(m); follow(m, fold, lead) }} />
              </div>
              <div className="min-w-0 p-4">
                {btData && !btError ? null : <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">{chartTitle}{chartHint}</div>}
                {btError ? failure(btError, lab.retry, true) : btData ? (
                  <ForecastCanvas cmp={c} bt={btData} fold={fold} lead={lead} inspected={inspected} title={chartTitle} hint={chartHint}
                    onFold={(f) => { lab.setFold(f); follow(model, f, lead) }}
                    onWeek={(f, l) => { lab.selectWeek(f, l); follow(model, f, l) }}
                    onInspect={show}
                    onClear={() => { lab.setFold(null); lab.setLead(null); follow(model, null, null) }} />
                ) : (
                  <div role="status" aria-busy="true" aria-label="Loading folds">
                    <Skeleton className="h-4 w-80 max-w-full" /><Skeleton className="mt-3 h-52 w-full" /><Skeleton className="mt-2 h-16 w-full" /><Skeleton className="mt-2 h-7 w-full" /><Skeleton className="mt-3 h-4 w-64" />
                  </div>
                )}
                <p className="sr-only" aria-live="polite">{`${NAMES[model]}, ${split === 'validation' ? 'validation' : 'exploratory tail'}. ${fold === null ? 'All folds' : `Fold ${fold + 1}`}${lead === null ? '' : `, ${lead} ${lead === 1 ? 'week' : 'weeks'} ahead`}.`}</p>
              </div>
            </div>
          </section>

          <section aria-label="Model comparison" className={`${surface} mt-2 px-3 py-3 sm:px-4 md:px-5`}>
            <ModelMatrix heading={<div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5"><h2 className="m-0 text-[17px] font-medium tracking-[-0.02em]">{split === 'validation' ? 'Model comparison' : 'Exploratory tail results'}</h2><p className="m-0 text-xs text-ink3">Pooled over {s.models[0].pooled.n} weekly errors per model, then by weeks ahead</p></div>} cmp={c} split={split} model={model} lead={lead} metric={lab.metric} inspected={inspected} onMetric={lab.setMetric}
              onModel={(m) => { lab.setModel(m); follow(m, fold, lead) }}
              onCell={(m, l) => { lab.selectCell(m, l); follow(m, fold, l) }} />
          </section>

          <section aria-label="Supporting analysis" className={`${surface} mt-4 px-3 md:px-4`}>
            <Section title="Fold results" hint={`${NAMES[model]}: each cutoff with its setting and scores`}>
              {btData ? <Folds b={btData} fold={fold} /> : btError ? <p role="status" className="m-0 text-[13px] text-ink3">Fold results are unavailable until the folds load.</p> : <Skeleton className="h-40 w-full" />}
            </Section>
            <Section title="Accuracy by forecast lead" hint={model === 'naive' ? 'Naive is the baseline' : `${NAMES[model]} against naive at each lead`}>
              <Lazy><LeadChart cmp={c} split={split} model={model} /></Lazy>
            </Section>
            <Section title="Order volume and the tail" hint="The weekly history behind every score">
              <Volume c={c} />
            </Section>
            <Section title="Does the winner hold up?" hint="Leave-one-fold-out sensitivity, for reading only">
              <p className="m-0 mb-4 max-w-[72ch] text-[13px] text-ink3">For reading only: the primary selection uses all validation folds.</p>
              <Lazy><SensitivityChart cmp={c} model={model} /></Lazy>
            </Section>
            <Section title="Benchmark runtime" hint="Offline wall time, not API latency">
              <Lazy height="h-80"><RuntimeChart cmp={c} split={split} /></Lazy>
            </Section>
            <Section title="Run details" hint="Identity, fold configurations, protocol and package versions">
              <h3 className="m-0 mb-3 text-[15px] font-medium">Experiment identity</h3>
              <Identity c={c} />
              <div className="mt-4">{btData ? <Inspector cmp={c} bt={btData} /> : btError ? <p role="status" className="m-0 text-[13px] text-ink3">Fold details are unavailable until the folds load.</p> : <Skeleton className="h-40 w-full" />}</div>
            </Section>
          </section>

          <footer className="mt-6 text-xs leading-relaxed text-ink3 [overflow-wrap:anywhere]">
            <p className="m-0">Dataset {c.identity.dataset_version}. Counts are orders placed per week. MAE and RMSE are in orders. Every score is historical: it measures past backtests and makes no claim about future accuracy.</p>
          </footer>
        </>
      )}
    </>
  )
}
