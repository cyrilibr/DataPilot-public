import { useRef, useState, type ReactNode } from 'react'
import type { LabComparison, LabMetrics, LabModel, LabSplit } from '../api/lab-types'
import { UNAVAILABLE } from '../lib/format'
import { HEAT_STEPS, heatStyle, heatSteps, type HeatMetric } from '../lib/labChart'
import { NAMES } from '../lib/labText'
import { Segmented, useWidth } from './ui'

const num = (v: number | null, digits = 1) => (v === null ? UNAVAILABLE : v.toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: digits }))
const pct = (v: number | null) => (v === null ? UNAVAILABLE : `${num(v)}%`)
/** Empirical coverage below the nominal 80%. Null (no bands) is never flagged: there is nothing to compare. */
const COVERAGE_TARGET = 0.8
export const belowTarget = (v: number | null) => v !== null && v < COVERAGE_TARGET
// Two decimals when one-decimal rounding would print "80.0%" for a value that is still under the target.
export const coverageText = (v: number | null) => (v === null ? UNAVAILABLE : `${num(v * 100, belowTarget(v) && Math.round(v * 1000) >= 800 ? 2 : 1)}%`)
const signed = (v: number) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${num(Math.abs(v) * 100)}%`

/** Coverage under the 80% target, always in words. `compact` (phones, and a table too narrow for the full phrase) shows "Below" and keeps the full words for screen readers. */
export function BelowTarget({ compact }: { compact?: boolean }) {
  return (
    <span title={compact ? 'Below the 80% target' : undefined} className="ml-1.5 inline-flex items-center gap-1 whitespace-nowrap text-[11px] font-medium text-caution">
      <svg aria-hidden width="10" height="10" viewBox="0 0 10 10"><path d="M5 1l4.5 8h-9z" fill="none" stroke="var(--caution)" strokeWidth="1.4" strokeLinejoin="round" /></svg>
      {compact ? <>Below<span className="sr-only"> 80% target</span></> : 'Below 80% target'}
    </span>
  )
}

export const METRIC_OPTIONS: { value: HeatMetric; label: string }[] = [{ value: 'mae', label: 'MAE' }, { value: 'wape_pct', label: 'WAPE' }, { value: 'coverage', label: 'Coverage' }]
const metricWord: Record<HeatMetric, string> = { mae: 'MAE', wape_pct: 'WAPE', coverage: '80% coverage' }
const cellText = (x: LabMetrics, m: HeatMetric) => (m === 'mae' ? num(x.mae, 0) : m === 'wape_pct' ? (x.wape_pct === null ? 'n/a' : `${num(x.wape_pct, 0)}%`) : x.coverage === null ? 'n/a' : `${num(x.coverage * 100, 0)}%`)
const cellWords = (x: LabMetrics, m: HeatMetric) =>
  m === 'mae' ? num(x.mae) : m === 'wape_pct' ? (x.wape_pct === null ? 'undefined, no orders in those weeks' : `${num(x.wape_pct)}%`) : x.coverage === null ? 'no bands yet' : `${coverageText(x.coverage)}, ${Math.round(x.coverage * x.interval_n)} of ${x.interval_n} weeks`
// One hue, light to dark, with the value printed in every cell (fills: heatStyle). Darker means a larger value of the chosen metric.

type View = 'all' | 'compare' | 'scores' | 'errors' | 'bands' | 'early' | 'late'
type Score = 'mae' | 'rmse' | 'wape' | 'skill' | 'coverage' | 'width'
const SCORE_HEAD: Record<Score, string> = { mae: 'MAE', rmse: 'RMSE', wape: 'WAPE', skill: 'Skill vs naive', coverage: '80% coverage', width: 'Mean width' }

export interface MatrixProps {
  cmp: LabComparison
  split: LabSplit
  model: LabModel
  lead: number | null
  metric: HeatMetric
  inspected?: string
  onModel: (m: LabModel) => void
  onCell: (m: LabModel, lead: number) => void
  onMetric: (m: HeatMetric) => void
  /** Title block, laid out on one row with the column and metric controls. */
  heading: ReactNode
}

/**
 * The leaderboard and the model-by-horizon matrix in one table: a model reads along one row from its pooled scores to all
 * eight leads. Where the canvas is too narrow for every column, a column group is chosen instead of shrinking the type.
 */
export function ModelMatrix({ cmp, split, model, lead, metric, inspected, onModel, onCell, onMetric, heading }: MatrixProps) {
  const box = useRef<HTMLDivElement>(null)
  const w = useWidth(box, 1100)
  const narrow = w < 560
  const [choice, setChoice] = useState<View>()
  // Wide: every column. Medium (a pinned evidence panel, a tablet): MAE and skill beside all eight leads, or every pooled
  // score. Phone: four groups that each fit without sideways scrolling.
  const options: { value: View; label: string }[] = narrow
    ? [{ value: 'scores', label: 'MAE and skill' }, { value: 'errors', label: 'RMSE and WAPE' }, { value: 'bands', label: 'Interval coverage and width' }, { value: 'early', label: 'Weeks 1 to 4 ahead' }, { value: 'late', label: 'Weeks 5 to 8 ahead' }]
    : [{ value: 'compare', label: 'Weeks ahead' }, { value: 'scores', label: 'All scores' }]
  const view: View = w >= 1020 ? 'all' : options.find((o) => o.value === choice)?.value ?? options[0].value
  const scores: Score[] = view === 'all' || (view === 'scores' && !narrow) ? ['mae', 'rmse', 'wape', 'skill', 'coverage', 'width'] : view === 'scores' ? ['mae', 'skill'] : view === 'errors' ? ['rmse', 'wape'] : view === 'bands' ? ['coverage', 'width'] : view === 'compare' ? ['mae', 'skill'] : []
  const showScores = scores.length > 0
  const leads = view === 'all' || view === 'compare' ? [1, 2, 3, 4, 5, 6, 7, 8] : view === 'early' ? [1, 2, 3, 4] : view === 'late' ? [5, 6, 7, 8] : []
  const rows = cmp[split].models
  const step = heatSteps(cmp, split, metric)
  const naive = rows.find((r) => r.model === 'naive')!
  const maxSkill = Math.max(...rows.map((r) => Math.abs(r.pooled.skill ?? 0)), 1e-9)
  const th = 'whitespace-nowrap px-2 py-1.5 text-xs font-medium text-ink3'
  const td = 'num whitespace-nowrap px-2 py-1 text-right text-[13px]'

  return (
    <div ref={box} className="min-w-0">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">{heading}</div>
        <div className={`flex flex-wrap items-center gap-2 ${narrow ? 'w-full' : ''}`}>
          {view !== 'all' && (narrow ? (
            <label className="flex w-full items-center gap-2 text-xs font-medium text-ink3">
              Columns
              <select value={view} onChange={(e) => setChoice(e.target.value as View)} className="h-8 min-w-0 flex-1 rounded-lg border border-line bg-panel px-2 text-[13px] text-ink">
                {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </label>
          ) : <Segmented label="Columns" value={view} options={options} onChange={setChoice} />)}
          {leads.length > 0 && (
            <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
              <span className="whitespace-nowrap text-xs font-medium text-ink3">Cells show</span>
              <Segmented label="Horizon metric" value={metric} options={METRIC_OPTIONS} onChange={onMetric} />
            </span>
          )}
        </div>
      </div>
      <div id="lab-matrix" role="region" aria-label={split === 'validation' ? 'Validation leaderboard' : 'Exploratory tail results'} tabIndex={0} className="overflow-x-auto rounded-lg">
        <table className="w-full border-collapse">
          <caption className="sr-only">Pooled metrics by model, validation order. Lower MAE is better. Coverage below the 80% target is marked in words. Weeks ahead show {metricWord[metric]} for each lead; select one to highlight that lead in the forecast chart.</caption>
          <thead>
            <tr className="border-b border-line">
              <th scope="col" className={`${th} text-left`}>Model</th>
              {scores.map((k) => <th key={k} scope="col" className={`${th} text-right`}>{SCORE_HEAD[k]}</th>)}
              {leads.map((l, k) => (
                <th key={l} scope="col" className={`${th} text-center ${k === 0 && showScores ? 'border-l border-line' : ''} ${lead === l ? 'text-accent' : ''}`}>
                  <abbr title={`${l} ${l === 1 ? 'week' : 'weeks'} ahead`} className="no-underline">W{l}</abbr>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => {
              const on = r.model === model, bearing = inspected === `model:${r.model}`
              const p = r.pooled
              return (
                <tr key={r.model} aria-current={on ? 'true' : undefined} className={`border-b border-line last:border-0 ${on ? 'bg-accentsoft/60' : ''}`}>
                  <th scope="row" className={`relative py-0.5 text-left font-medium ${narrow ? 'px-1 text-[13px]' : 'px-2.5 text-[14px]'} ${bearing ? 'shadow-[inset_3px_0_0_var(--accent)]' : ''}`}>
                    <button type="button" aria-pressed={on} onClick={() => onModel(r.model)} className={`flex min-h-7 items-center gap-2 rounded-md pr-1 text-left ${on ? 'text-ink' : 'text-ink2 hover:text-ink'}`}>
                      <span className="num w-3.5 shrink-0 text-xs text-ink3">{i + 1}</span>
                      <span className={on ? 'font-medium' : ''}>{NAMES[r.model]}</span>
                      {r.model === cmp.identity.selected && (
                        <span title="Validation winner" className="grid size-[18px] place-items-center rounded-full bg-positivesoft text-positive">
                          <svg aria-hidden width="11" height="11" viewBox="0 0 12 12"><path d="M2.5 6.2l2.3 2.3 4.7-5" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg>
                          <span className="sr-only">Validation winner</span>
                        </span>
                      )}
                    </button>
                  </th>
                  {scores.map((k) => {
                    const cell = {
                      mae: <td key={k} className={`${td} ${on ? 'font-medium' : ''}`}>{num(p.mae)}</td>,
                      rmse: <td key={k} className={td}>{num(p.rmse)}</td>,
                      wape: <td key={k} className={td}>{pct(p.wape_pct)}</td>,
                      skill: (
                        <td key={k} className={td}>
                          {r.model === 'naive' ? <span className="text-ink3">Baseline</span> : p.skill === null ? UNAVAILABLE : (
                            <span className="inline-flex items-center justify-end gap-2">
                              {view === 'all' && (
                              <span aria-hidden className="relative inline-block h-1.5 w-12 overflow-hidden rounded-full bg-sunken">
                                <span className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${(100 * Math.abs(p.skill)) / maxSkill}%`, background: p.skill > 0 ? 'var(--positive)' : 'var(--caution)' }} />
                              </span>
                            )}
                              <span className={p.skill > 0 ? 'text-positive' : p.skill < 0 ? 'text-caution' : ''}>{signed(p.skill)}</span>
                            </span>
                          )}
                        </td>
                      ),
                      coverage: <td key={k} className={narrow ? td.replace('whitespace-nowrap', '') : td}><span className="whitespace-nowrap">{coverageText(p.coverage)}{p.interval_n > 0 && <span className="text-ink3"> ({p.interval_n})</span>}</span>{belowTarget(p.coverage) && <BelowTarget compact={narrow || w < 1100} />}</td>,
                      width: <td key={k} className={td}>{num(p.mean_width)}</td>,
                    }
                    return cell[k]
                  })}
                  {leads.map((l, k) => {
                    const x = r.by_lead[l - 1], s = step(r.model, l), pressed = on && lead === l
                    const vsNaive = r.model === 'naive' || metric === 'coverage' || x[metric] === null || naive.by_lead[l - 1][metric] === null ? '' : `, ${x[metric]! < naive.by_lead[l - 1][metric]! ? 'below' : x[metric]! > naive.by_lead[l - 1][metric]! ? 'above' : 'equal to'} naive`
                    const name = `${NAMES[r.model]}, ${l} ${l === 1 ? 'week' : 'weeks'} ahead, ${metricWord[metric]} ${cellWords(x, metric)}${vsNaive}`
                    return (
                      <td key={l} className={`p-[2px] ${k === 0 && showScores ? 'border-l border-line pl-1.5' : ''}`}>
                        <button type="button" aria-pressed={pressed} aria-label={name} title={name} onClick={() => onCell(r.model, l)}
                          style={s === null ? undefined : heatStyle(s)}
                          className={`num block h-7 w-full ${narrow ? 'min-w-7' : 'min-w-10'} rounded-[5px] px-1 text-center text-[13px] transition-shadow ${s === null ? 'border border-dashed border-edge text-ink3' : ''} ${pressed || inspected === `cell:${r.model}:${l}` ? 'shadow-[0_0_0_2px_var(--panel),0_0_0_4px_var(--ink)]' : lead === l ? 'shadow-[inset_0_0_0_1px_var(--accent)]' : ''}`}>
                          {cellText(x, metric)}
                        </button>
                      </td>
                    )
                  })}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-x-6 gap-y-2 text-xs text-ink3">
        <p className="m-0">
          {split === 'validation' ? 'Ranked by pooled MAE in orders per week, lower is better; ties follow the frozen model order.' : 'Validation order. The known tail never ranks, selects or tunes a model.'}
          {leads.length > 0 && (metric === 'coverage' ? ' Coverage only counts folds that had bands; a dash means none yet.' : metric === 'wape_pct' ? ' A dash means no orders were placed in those weeks, so WAPE is undefined.' : '')}
        </p>
        {leads.length > 0 && (
          <p aria-hidden className="m-0 flex items-center gap-1.5">Low{Array.from({ length: HEAT_STEPS }, (_, s) => <span key={s} className="h-2.5 w-4 rounded-[3px]" style={{ background: heatStyle(s).background }} />)}High</p>
        )}
      </div>
    </div>
  )
}
