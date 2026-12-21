import { useId, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import type { LabBacktest, LabComparison } from '../api/lab-types'
import { longDate, monthYear } from '../lib/dates'
import { forecastWindow, niceMax, type WindowWeek } from '../lib/labChart'
import { NAMES } from '../lib/labText'
import { useWidth } from './ui'

const n1 = (v: number) => v.toLocaleString('en-US', { maximumFractionDigits: 1, minimumFractionDigits: 1 })
const int = (v: number) => v.toLocaleString('en-US')
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))

/** Plain-language reading of one week: what was observed, what was predicted from which cutoff, and where the band was. */
export function describeWeek(w: WindowWeek, bt: LabBacktest): string {
  const head = `Week of ${longDate(w.week)}: ${int(w.actual)} orders`
  if (!w.point) return `${head}. Observed, not forecast in this split.`
  const iv = w.point.interval
  return `${head}, predicted ${n1(w.point.predicted)} by ${NAMES[bt.model]} (fold ${w.fold! + 1}, ${w.lead} ${w.lead === 1 ? 'week' : 'weeks'} ahead). ${iv ? `${w.inside ? 'Inside' : 'Outside'} the 80% band, ${n1(iv.lower)} to ${n1(iv.upper)}.` : 'No 80% band yet.'}`
}

const Swatch = ({ kind }: { kind: 'actual' | 'model' | 'band' | 'miss' | 'zero' }) => (
  <svg aria-hidden width="18" height="10" className="shrink-0">
    {kind === 'actual' && <path d="M1 5h16" stroke="var(--ink)" strokeWidth="1.5" />}
    {kind === 'model' && <path d="M1 5h16" stroke="var(--accent)" strokeWidth="2" />}
    {kind === 'band' && <rect x="1" y="1" width="16" height="8" rx="2" fill="var(--accent)" fillOpacity=".22" />}
    {kind === 'miss' && <circle cx="9" cy="5" r="3.5" fill="var(--panel)" stroke="var(--caution)" strokeWidth="1.5" />}
    {kind === 'zero' && <rect x="5.5" y="1.5" width="7" height="7" fill="var(--panel)" stroke="var(--ink-2)" strokeWidth="1.3" />}
  </svg>
)

export interface ForecastProps {
  cmp: LabComparison
  bt: LabBacktest
  fold: number | null
  lead: number | null
  /** The evidence item an open panel is explaining, so the chart can mark it. */
  inspected?: string
  /** Heading and scope note share the legend's row, so the chart keeps its height and the page gives the space to the matrix. */
  title: ReactNode
  hint: ReactNode
  onFold: (f: number | null) => void
  onWeek: (f: number, l: number) => void
  onInspect: (id: string) => void
  onClear: () => void
}

/**
 * Actual against predicted for every fold of the split, with every 80% band drawn in full: the y-axis runs from zero to the
 * largest actual, prediction or upper bound in view. Below it, the rolling origins on the same x-scale; a week cursor runs
 * through both. A selected fold is highlighted, never filtered, so the other folds stay in view.
 */
export function ForecastCanvas({ cmp, bt, fold, lead, inspected, title, hint, onFold, onWeek, onInspect, onClear }: ForecastProps) {
  const box = useRef<HTMLDivElement>(null)
  const w = useWidth(box, 720)
  const desc = useId()
  const [hover, setHover] = useState<number | null>(null)
  const [cursor, setCursor] = useState<number | null>(null)
  const mini = w < 520
  const pad = { l: mini ? 36 : 46, r: 6, t: 10, b: 22 }
  const H = mini ? 168 : 176
  const win = forecastWindow(cmp, bt, bt.split === 'validation' ? 8 : 16)
  const { weeks, folds } = win
  const n = weeks.length, dx = (w - pad.l - pad.r) / n
  const x = (i: number) => pad.l + dx * (i + 0.5)
  const step = niceMax(win.max / 4), top = Math.ceil(win.max / step - 1e-9) * step
  const y = (v: number) => pad.t + H - (v / top) * H
  const ticks = Array.from({ length: Math.round(top / step) + 1 }, (_, k) => k * step)
  const tickCount = mini ? 3 : 6
  const xTicks = Array.from({ length: tickCount }, (_, k) => Math.round(((n - 1) * k) / (tickCount - 1)))

  const selected = fold !== null && lead !== null ? folds[fold].first + lead - 1 : null
  const pointer = hover ?? cursor
  const reading = pointer ?? selected
  const weekInspected = selected !== null && inspected === `week:${fold}:${lead}`
  const dim = (k: number) => (fold === null || fold === k ? 1 : 0.4)

  const scored = weeks.filter((x) => x.point)
  const banded = scored.filter((x) => x.point!.interval)
  const misses = scored.filter((x) => x.inside === false)
  const zeros = weeks.filter((x) => x.actual === 0)
  const path = (pts: [number, number][]) => pts.map(([a, b], i) => `${i ? 'L' : 'M'}${a.toFixed(1)},${b.toFixed(1)}`).join('')
  // Interval runs inside a fold; a fold without bands draws none, never a zero-width band.
  const bandRuns = (k: number) => {
    const out: WindowWeek[][] = []
    let run: WindowWeek[] = []
    for (const wk of weeks.filter((x) => x.fold === k)) { if (wk.point!.interval) run.push(wk); else if (run.length) { out.push(run); run = [] } }
    return run.length ? [...out, run] : out
  }

  const pick = (i: number) => { const wk = weeks[i]; if (wk.fold !== null) onWeek(wk.fold, wk.lead!) }
  const at = (e: MouseEvent<SVGSVGElement>) => clamp(Math.floor((e.clientX - e.currentTarget.getBoundingClientRect().left - pad.l) / dx), 0, n - 1)
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const base = cursor ?? selected ?? (scored[0]?.i ?? 0)
    const move: Record<string, number> = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageUp: -8, PageDown: 8 }
    if (e.key in move) setCursor(clamp(base + move[e.key], 0, n - 1))
    else if (e.key === 'Home') setCursor(0)
    else if (e.key === 'End') setCursor(n - 1)
    else if (e.key === 'Enter' || e.key === ' ') {
      const wk = weeks[base]
      if (wk.fold === null) return
      onWeek(wk.fold, wk.lead!)
      onInspect(`week:${wk.fold}:${wk.lead}`)
    } else if (e.key === 'Escape' && (fold !== null || lead !== null || cursor !== null)) { setCursor(null); onClear() }
    else return
    e.preventDefault()
  }

  const rowH = folds.length > 1 ? 7 : 10
  const diagramH = folds.length * rowH + 4
  const blockL = (k: number) => x(folds[k].first) - dx / 2
  const blockW = (k: number) => (folds[k].last - folds[k].first + 1) * dx
  const label = bt.split === 'validation' ? 'validation' : 'exploratory tail'

  return (
    <div ref={box} className="min-w-0">
      <div className="mb-1.5 flex flex-wrap items-baseline gap-x-4 gap-y-1">
      {title}
      <ul className="m-0 flex list-none flex-wrap gap-x-3.5 gap-y-1 p-0 text-xs text-ink2">
        <li className="flex items-center gap-1.5"><Swatch kind="actual" />Actual</li>
        <li className="flex items-center gap-1.5"><Swatch kind="model" />{NAMES[bt.model]}</li>
        <li className="flex items-center gap-1.5"><Swatch kind="band" />80% interval</li>
        <li className="flex items-center gap-1.5"><Swatch kind="miss" />Outside its interval</li>
        {zeros.length > 0 && <li className="flex items-center gap-1.5"><Swatch kind="zero" />No orders</li>}
      </ul>
      {hint}
      </div>

      <div
        id="lab-chart"
        tabIndex={0}
        role="slider"
        aria-label={`Weeks in the ${NAMES[bt.model]} forecast chart. Arrow keys move, Enter selects a forecast week and shows its evidence, Escape clears.`}
        aria-describedby={desc}
        aria-valuemin={1}
        aria-valuemax={n}
        aria-valuenow={(reading ?? 0) + 1}
        aria-valuetext={reading === null ? 'No week selected' : describeWeek(weeks[reading], bt)}
        onKeyDown={onKey}
        onBlur={() => setCursor(null)}
        className="relative mt-2 rounded-lg outline-offset-4"
      >
        <p id={desc} className="sr-only">
          {`${NAMES[bt.model]}, ${label}: ${n} weeks, ${scored.length} predicted target weeks in ${folds.length} ${folds.length === 1 ? 'fold' : 'folds'}, ${banded.length} with an 80% interval, ${misses.length} actuals outside their interval. The axis runs from 0 to ${int(top)} orders, so no interval is cut off.`}
        </p>
        <svg width={w} height={H + pad.t + pad.b} className="block cursor-crosshair touch-pan-y select-none" aria-hidden
          onPointerMove={(e) => setHover(at(e))} onPointerLeave={() => setHover(null)} onClick={(e) => pick(at(e))}>
          {fold !== null && <rect x={blockL(fold)} y={pad.t} width={blockW(fold)} height={H} fill="var(--accent)" fillOpacity=".08" />}
          {lead !== null && folds.map((f) => <rect key={f.index} x={x(f.first + lead - 1) - dx / 2} y={pad.t} width={dx} height={H} fill="var(--accent)" fillOpacity=".1" />)}
          {ticks.map((t) => (
            <g key={t}>
              <line x1={pad.l} x2={w - pad.r} y1={y(t)} y2={y(t)} stroke="var(--line)" />
              <text x={pad.l - 6} y={y(t) + 3.5} textAnchor="end" fontSize="11" fill="var(--ink-3)" className="num">{t >= 10000 ? `${t / 1000}k` : int(t)}</text>
            </g>
          ))}
          {folds.map((f) => <line key={f.cutoff} x1={blockL(f.index)} x2={blockL(f.index)} y1={pad.t} y2={pad.t + H} stroke="var(--edge)" strokeDasharray="3 3" />)}
          {folds.map((f) => bandRuns(f.index).map((r) => (
            r.length === 1
              ? <rect key={r[0].week} x={x(r[0].i) - 1.5} width={3} y={y(r[0].point!.interval!.upper)} height={y(r[0].point!.interval!.lower) - y(r[0].point!.interval!.upper)} fill="var(--accent)" fillOpacity={fold === f.index ? 0.3 : 0.18} />
              : <path key={r[0].week} d={`${path(r.map((p) => [x(p.i), y(p.point!.interval!.upper)]))}L${path([...r].reverse().map((p) => [x(p.i), y(p.point!.interval!.lower)])).slice(1)}Z`} fill="var(--accent)" fillOpacity={fold === f.index ? 0.3 : 0.18} />
          )))}
          {folds.map((f) => <path key={f.cutoff} d={path(weeks.filter((p) => p.fold === f.index).map((p) => [x(p.i), y(p.point!.predicted)]))} fill="none" stroke="var(--accent)" strokeWidth={fold === f.index ? 2.5 : 2} strokeOpacity={dim(f.index)} strokeLinejoin="round" />)}
          <path d={path(weeks.map((p) => [x(p.i), y(p.actual)]))} fill="none" stroke="var(--ink)" strokeWidth="1.5" strokeLinejoin="round" />
          {misses.filter((p) => p.actual !== 0).map((p) => <circle key={p.week} cx={x(p.i)} cy={y(p.actual)} r={3.5} fill="var(--panel)" stroke="var(--caution)" strokeWidth="1.5" />)}
          {/* An observed zero stays a square; outside its band the square takes the miss colour, so neither fact hides the other. */}
          {zeros.map((p) => <rect key={p.week} x={x(p.i) - 3.5} y={y(0) - 3.5} width={7} height={7} fill="var(--panel)" stroke={p.inside === false ? 'var(--caution)' : 'var(--ink-2)'} strokeWidth="1.5" />)}
          {lead !== null && folds.map((f) => { const p = weeks[f.first + lead - 1]; return <circle key={f.index} cx={x(p.i)} cy={y(p.point!.predicted)} r={3.5} fill="var(--accent)" stroke="var(--panel)" strokeWidth="1.5" opacity={dim(f.index)} /> })}
          {selected !== null && (
            <g>
              <line x1={x(selected)} x2={x(selected)} y1={pad.t} y2={pad.t + H} stroke={weekInspected ? 'var(--accent)' : 'var(--ink-2)'} strokeWidth={weekInspected ? 2 : 1} />
              <circle cx={x(selected)} cy={y(weeks[selected].actual)} r={4.5} fill="var(--ink)" stroke="var(--panel)" strokeWidth="2" />
              <circle cx={x(selected)} cy={y(weeks[selected].point!.predicted)} r={5} fill="var(--accent)" stroke="var(--panel)" strokeWidth="2" />
            </g>
          )}
          {pointer !== null && pointer !== selected && <line x1={x(pointer)} x2={x(pointer)} y1={pad.t} y2={pad.t + H} stroke="var(--ink-3)" strokeDasharray="2 3" />}
          {xTicks.map((i, k) => (
            <text key={i} x={x(i)} y={H + pad.t + 16} fontSize="11" fill="var(--ink-3)" textAnchor={k === 0 ? 'start' : k === xTicks.length - 1 ? 'end' : 'middle'}>{monthYear(weeks[i].week)}</text>
          ))}
        </svg>
      </div>

      {/* Rolling origins on the chart's x-scale: training reaches back to the first week, then eight scored weeks. */}
      <figure className="m-0 mt-1">
        <svg width={w} height={diagramH} aria-hidden className="block">
          {folds.map((f) => (
            <g key={f.index} opacity={dim(f.index)}>
              <line x1={pad.l} x2={blockL(f.index)} y1={4 + f.index * rowH} y2={4 + f.index * rowH} stroke="var(--graphite)" strokeOpacity=".45" strokeWidth="2" />
              <rect x={blockL(f.index) + 0.5} y={4 + f.index * rowH - 2} width={blockW(f.index) - 1} height={4} rx={1}
                fill={f.calibrated ? 'var(--accent)' : 'var(--panel)'} stroke="var(--accent)" strokeWidth={f.calibrated ? 0 : 1} />
            </g>
          ))}
          {pointer !== null && <line x1={x(pointer)} x2={x(pointer)} y1={0} y2={diagramH} stroke="var(--ink-3)" strokeDasharray="2 3" />}
        </svg>
        <div role="group" aria-label="Fold to show" className="relative mt-1 h-7">
          <button type="button" aria-pressed={fold === null} onClick={() => onFold(null)} style={{ width: pad.l - 6 }}
            className={`absolute left-0 top-0 h-7 rounded-md text-xs font-medium transition ${fold === null ? 'bg-accentsoft text-ink shadow-[inset_0_0_0_1px_var(--accent)]' : 'bg-sunken text-ink2 hover:bg-hover hover:text-ink'}`}>
            <span aria-hidden>All</span><span className="sr-only">All folds</span>
          </button>
          {folds.map((f) => {
            const on = fold === f.index, bearing = inspected === `fold:${f.index}`
            return (
              <button key={f.cutoff} type="button" aria-pressed={on} onClick={() => onFold(on ? null : f.index)} style={{ left: blockL(f.index) + 1, width: blockW(f.index) - 2 }}
                aria-label={`Fold ${f.index + 1}, cutoff ${longDate(f.cutoff)}, ${f.trainWeeks} training weeks${f.calibrated ? '' : ', no 80% interval yet'}`}
                className={`num absolute top-0 h-7 overflow-hidden whitespace-nowrap rounded-md text-xs transition ${on ? 'bg-accentsoft font-medium text-ink' : 'bg-sunken text-ink2 hover:bg-hover hover:text-ink'} ${bearing ? 'shadow-[inset_3px_0_0_var(--accent),inset_0_0_0_1px_var(--accent)]' : on ? 'shadow-[inset_0_0_0_1px_var(--accent)]' : ''}`}>
                {blockW(f.index) >= 58 ? `Fold ${f.index + 1}` : f.index + 1}
              </button>
            )
          })}
        </div>
        <figcaption className="mt-1 text-xs leading-relaxed text-ink3">
          Rolling origins: each fold trains on every earlier week (grey line) and scores the next eight (blue).{folds.some((f) => !f.calibrated) ? ' Hollow: no 80% interval yet.' : ''}
        </figcaption>
      </figure>

      <div className="mt-1.5 flex min-h-8 flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-line pt-1.5 text-[13px]">
        <p className="num m-0 min-w-0 flex-1 text-ink2">
          {reading !== null ? describeWeek(weeks[reading], bt) : fold !== null ? `Fold ${fold + 1} selected. Select a week inside it, or use the arrow keys on the chart.` : 'Point at the chart for a week, or select one to compare it everywhere.'}
        </p>
        {selected !== null && (
          <button type="button" onClick={() => onInspect(`week:${fold}:${lead}`)} className="rounded-md px-2 py-1 text-[13px] font-medium text-accent hover:bg-hover">Week evidence</button>
        )}
      </div>

      {/* The plotted numbers, for screen readers and as a check on the drawing. */}
      <div className="sr-only">
        <table>
          <caption>{`${NAMES[bt.model]} ${label} weekly data`}</caption>
          <thead><tr>{['Week', 'Fold', 'Lead', 'Actual', 'Predicted', 'Lower', 'Upper'].map((h) => <th key={h} scope="col">{h}</th>)}</tr></thead>
          <tbody>{scored.map((p) => <tr key={p.week}><th scope="row">{p.week}</th><td>{p.fold! + 1}</td><td>{p.lead}</td><td>{p.actual}</td><td>{n1(p.point!.predicted)}</td><td>{p.point!.interval ? n1(p.point!.interval.lower) : 'none'}</td><td>{p.point!.interval ? n1(p.point!.interval.upper) : 'none'}</td></tr>)}</tbody>
        </table>
      </div>
    </div>
  )
}
