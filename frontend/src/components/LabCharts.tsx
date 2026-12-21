import { Bar, BarChart, CartesianGrid, Legend, Line, LineChart, ReferenceArea, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import type { LabComparison, LabModel, LabSplit } from '../api/lab-types'
import { longDate, shortDate } from '../lib/dates'
import { formatInt } from '../lib/format'
import { leadRows, runtimeRows, sensitivityRows } from '../lib/labChart'
import { NAMES } from '../lib/labText'
import { prefersReducedMotion } from '../lib/motion'
import { useState, type ReactNode } from 'react'

const axis = { fontSize: 11, fill: 'var(--ink-3)' }
const grid = <CartesianGrid vertical={false} stroke="var(--line)" />
const n1 = (v: number) => v.toLocaleString('en-US', { maximumFractionDigits: 1 })
const phaseLabel = (value: string) => ({ value, position: 'insideTopLeft' as const, fontSize: 10, fill: 'var(--ink-3)' })
const tipBox = 'rounded-[12px] border border-line bg-panel px-3 py-2 text-xs shadow-[var(--shadow)]'

function Frame({ title, caption, summary, height = 'h-72', children }: { title: string; caption?: string; summary: string; height?: string; children: ReactNode }) {
  return (
    <figure className="m-0 min-w-0">
      <figcaption className="mb-3">
        <h3 className="m-0 text-[15px] font-medium">{title}</h3>
        {caption && <p className="m-0 mt-0.5 max-w-[70ch] text-[13px] text-ink3">{caption}</p>}
      </figcaption>
      <div role="img" aria-label={summary} className={`${height} w-full`}>{children}</div>
    </figure>
  )
}
const Key = ({ items }: { items: { color: string; label: string; kind?: 'line' | 'dash' | 'band' | 'dot' | 'none' }[] }) => (
  <ul className="m-0 mt-3 flex list-none flex-wrap gap-x-5 gap-y-1.5 p-0 text-xs text-ink2">
    {items.map((i) => (
      <li key={i.label} className="flex items-center gap-2">
        <span aria-hidden className={`inline-block ${i.kind === 'band' ? 'h-3 w-5 rounded-sm opacity-30' : i.kind === 'none' ? 'h-3 w-5 rounded-sm border border-ink3 !bg-transparent' : i.kind === 'dot' ? 'size-2 rounded-full' : 'h-0.5 w-5'}`} style={{ background: i.kind === 'dash' ? `repeating-linear-gradient(90deg, ${i.color} 0 4px, transparent 4px 7px)` : i.color }} />{i.label}
      </li>
    ))}
  </ul>
)
// The wrapper carries sr-only: table layout ignores width and overflow on a <table> itself, so cells would widen the page.
const SrTable = ({ caption, head, rows }: { caption: string; head: string[]; rows: (string | number)[][] }) => (
  <div className="sr-only">
    <table>
      <caption>{caption}</caption>
      <thead><tr>{head.map((h) => <th key={h} scope="col">{h}</th>)}</tr></thead>
      <tbody>{rows.map((r, i) => <tr key={i}>{r.map((c, j) => (j === 0 ? <th key={j} scope="row">{c}</th> : <td key={j}>{c}</td>))}</tr>)}</tbody>
    </table>
  </div>
)

export function LeadChart({ cmp, split, model }: { cmp: LabComparison; split: LabSplit; model: LabModel }) {
  const reduce = prefersReducedMotion()
  const rows = leadRows(cmp, split, model)
  const isNaive = model === 'naive'
  const data = rows.map((r) => ({ lead: `${r.lead}`, [NAMES[model]]: r.model, Naive: r.naive }))
  return (
    <div>
      <Frame title="MAE by forecast lead" caption="Mean absolute error in orders per week for each of the eight leads, straight from the API's per-lead metrics." summary={`Grouped bars of MAE for leads 1 to 8, ${NAMES[model]}${isNaive ? ' only' : ' against naive'}.`}>
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }} barGap={3}>
            {grid}
            <XAxis dataKey="lead" tick={axis} tickLine={false} axisLine={{ stroke: 'var(--line)' }} label={{ value: 'Weeks ahead', position: 'insideBottom', offset: 0, fontSize: 11, fill: 'var(--ink-3)' }} height={44} />
            <YAxis tick={axis} tickLine={false} axisLine={false} width={44} />
            <Tooltip cursor={{ fill: 'var(--hover)' }} formatter={(v) => n1(Number(v))} labelFormatter={(l) => `Lead ${l}`} contentStyle={{ background: 'var(--panel)', border: '1px solid var(--line)', borderRadius: 12, fontSize: 12 }} />
            <Legend verticalAlign="top" height={24} iconType="square" wrapperStyle={{ fontSize: 12 }} />
            <Bar dataKey={NAMES[model]} fill="var(--accent)" radius={[3, 3, 0, 0]} isAnimationActive={!reduce} />
            {!isNaive && <Bar dataKey="Naive" fill="var(--graphite)" fillOpacity={0.55} radius={[3, 3, 0, 0]} isAnimationActive={!reduce} />}
          </BarChart>
        </ResponsiveContainer>
      </Frame>
      <div role="region" aria-label="Lead metrics table" tabIndex={0} className="mt-4 overflow-x-auto rounded-lg">
        <table className="w-full border-collapse text-[13px]">
          <caption className="sr-only">Selected model against naive by lead</caption>
          <thead><tr className="border-b border-line text-xs text-ink3">{['Lead', 'MAE', 'Naive MAE', 'RMSE', 'Naive RMSE', 'Skill vs naive', 'Coverage'].map((h) => <th key={h} scope="col" className="whitespace-nowrap px-3 py-2 text-right font-medium first:text-left">{h}</th>)}</tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.lead} className="num border-b border-line last:border-0">
                <th scope="row" className="px-3 py-2 text-left font-medium">{r.lead} {r.lead === 1 ? 'week' : 'weeks'}</th>
                <td className="px-3 py-2 text-right">{n1(r.model)}</td><td className="px-3 py-2 text-right text-ink3">{n1(r.naive)}</td>
                <td className="px-3 py-2 text-right">{n1(r.modelRmse)}</td><td className="px-3 py-2 text-right text-ink3">{n1(r.naiveRmse)}</td>
                <td className="px-3 py-2 text-right">{r.skill === null ? 'Unavailable' : r.skill.toFixed(2)}</td>
                <td className="px-3 py-2 text-right">{r.coverage === null ? 'No bands' : `${Math.round(r.coverage * 100)}% of ${r.intervals}`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

export function VolumeChart({ cmp }: { cmp: LabComparison }) {
  const reduce = prefersReducedMotion()
  const w = cmp.weekly_actuals
  const first = (p: string) => w.find((x) => x.phase === p)!.week_start
  const data = w.map((x) => ({ week: x.week_start, orders: x.orders_placed, days: x.active_days, zero: x.orders_placed === 0 }))
  return (
    <div>
      <Frame title="Weekly orders placed" caption="Every interior week in the evaluation. Shaded regions mark the phases the protocol assigns to each week." summary={`Bar chart of ${w.length} weekly order counts with initial training, validation and exploratory tail phases shaded.`}>
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }} barCategoryGap={1}>
            {grid}
            <XAxis dataKey="week" tick={axis} tickLine={false} axisLine={{ stroke: 'var(--line)' }} minTickGap={36} tickMargin={8} tickFormatter={shortDate} />
            <YAxis tick={axis} tickLine={false} axisLine={false} width={44} allowDecimals={false} />
            <ReferenceArea x1={w[0].week_start} x2={first('validation')} fillOpacity={0} ifOverflow="hidden" label={phaseLabel('Initial training')} />
            <ReferenceArea x1={first('validation')} x2={first('exploratory_tail')} fill="var(--accent)" fillOpacity={0.07} ifOverflow="hidden" label={phaseLabel('Validation')} />
            <ReferenceArea x1={first('exploratory_tail')} x2={w.at(-1)!.week_start} fill="var(--ink-3)" fillOpacity={0.16} ifOverflow="hidden" label={phaseLabel('Tail')} />
            <Tooltip cursor={{ fill: 'var(--hover)' }} content={({ active, payload }) => {
              const p = active ? (payload?.[0]?.payload as (typeof data)[number] | undefined) : undefined
              return p ? <div className={tipBox}><p className="m-0 font-medium text-ink">Week of {longDate(p.week)}</p><p className="num m-0 mt-1 text-ink2">{formatInt(p.orders)} orders on {p.days} active {p.days === 1 ? 'day' : 'days'}{p.zero ? ', a zero week' : ''}</p></div> : null
            }} />
            <Bar dataKey="orders" fill="var(--graphite)" fillOpacity={0.85} isAnimationActive={!reduce} />
          </BarChart>
        </ResponsiveContainer>
      </Frame>
      <Key items={[{ color: 'var(--graphite)', label: 'Weekly orders', kind: 'dot' }, { color: 'transparent', label: 'Initial training (unshaded)', kind: 'none' }, { color: 'var(--accent)', label: 'Validation weeks', kind: 'band' }, { color: 'var(--ink-3)', label: 'Exploratory tail weeks (grey, never selects a model)', kind: 'band' }]} />
      <SrTable caption="Weekly orders and active days" head={['Week', 'Orders', 'Active days', 'Phase']} rows={w.map((x) => [x.week_start, x.orders_placed, x.active_days, x.phase])} />
    </div>
  )
}

function SensitivityTip({ active, payload, label, model, pinned }: { active?: boolean; payload?: { dataKey?: string; value?: number }[]; label?: string; model: LabModel; pinned: LabModel | null }) {
  if (!active || !payload?.length) return null
  const rows = payload.filter((p) => typeof p.value === 'number').map((p) => ({ m: p.dataKey as LabModel, v: p.value as number })).sort((x, y) => x.v - y.v)
  return (
    <div className={tipBox}>
      <p className="m-0 font-medium text-ink">Omitting fold at {longDate(String(label))}</p>
      <ol className="num m-0 mt-1 list-none p-0">
        {rows.map((r, i) => (
          <li key={r.m} className={`flex justify-between gap-4 ${r.m === model || r.m === pinned ? 'font-medium text-ink' : 'text-ink2'}`}>
            <span>{i + 1}. {NAMES[r.m]}{r.m === model ? ' (selected)' : r.m === pinned ? ' (highlighted)' : ''}</span><span>{n1(r.v)}</span>
          </li>
        ))}
      </ol>
    </div>
  )
}

export function SensitivityChart({ cmp, model }: { cmp: LabComparison; model: LabModel }) {
  const reduce = prefersReducedMotion()
  const [pin, setPin] = useState<LabModel | null>(null)
  const [hover, setHover] = useState<LabModel | null>(null)
  const rows = sensitivityRows(cmp)
  const data = rows.map((r) => ({ omitted: r.omitted, ...r.mae }))
  const others = (Object.keys(rows[0].mae) as LabModel[]).filter((m) => m !== model)
  const pinned = pin && pin !== model ? pin : null
  const lit = hover && hover !== model ? hover : pinned
  return (
    <div>
      <Frame title="MAE when one validation fold is left out" caption="Each point re-scores the validation models without one fold. Scoring only: nothing is retrained and the primary selection stays based on all validation folds." summary={`Lines of mean MAE per model after omitting each of ${rows.length} validation folds in turn. ${NAMES[model]} is highlighted${pinned ? `, compared with ${NAMES[pinned]}` : ''}. The table below the chart lists every model.`}>
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={data} margin={{ top: 8, right: 12, bottom: 0, left: 0 }}>
            {grid}
            <XAxis dataKey="omitted" tick={axis} tickLine={false} axisLine={{ stroke: 'var(--line)' }} tickMargin={8} tickFormatter={shortDate} minTickGap={24} />
            <YAxis tick={axis} tickLine={false} axisLine={false} width={44} domain={['auto', 'auto']} />
            <Tooltip cursor={{ stroke: 'var(--ink-3)', strokeDasharray: '3 3' }} content={<SensitivityTip model={model} pinned={lit} />} />
            {others.map((m) => <Line key={m} dataKey={m} name={NAMES[m]} stroke={m === lit ? 'var(--ink)' : 'var(--graphite)'} strokeOpacity={m === lit ? 1 : lit ? 0.25 : 0.45} strokeWidth={m === lit ? 2.25 : 1.25} strokeDasharray={m === lit ? '6 3' : undefined} dot={m === lit ? { r: 3, fill: 'var(--ink)', strokeWidth: 0 } : false} isAnimationActive={!reduce} />)}
            <Line dataKey={model} name={NAMES[model]} stroke="var(--accent)" strokeWidth={2.5} dot={{ r: 3, fill: 'var(--accent)', strokeWidth: 0 }} isAnimationActive={!reduce} />
          </LineChart>
        </ResponsiveContainer>
      </Frame>
      <div role="group" aria-label="Highlight a model for comparison" className="mt-3 flex flex-wrap items-center gap-2 text-xs">
        <span className="inline-flex items-center gap-2 px-1 py-1 font-medium text-ink"><span aria-hidden className="h-0.5 w-5 bg-accent" />{NAMES[model]} (selected)</span>
        {others.map((m) => (
          <button key={m} type="button" aria-pressed={pinned === m} onClick={() => setPin(pinned === m ? null : m)} onMouseEnter={() => setHover(m)} onMouseLeave={() => setHover(null)} onFocus={() => setHover(m)} onBlur={() => setHover(null)}
            className={`inline-flex items-center gap-2 rounded-[8px] px-2 py-1 transition active:scale-95 ${pinned === m ? 'bg-hover font-medium text-ink' : 'text-ink2 hover:bg-hover'}`}>
            <span aria-hidden className="h-0.5 w-5" style={{ background: pinned === m ? 'repeating-linear-gradient(90deg, var(--ink) 0 4px, transparent 4px 7px)' : 'var(--graphite)', opacity: pinned === m ? 1 : 0.45 }} />{NAMES[m]}
          </button>
        ))}
      </div>
      <ul aria-label="Winner after each omission" className="m-0 mt-4 flex list-none flex-wrap gap-x-5 gap-y-1.5 p-0">
        {rows.map((r) => (
          <li key={r.omitted} className={`text-xs ${r.changed ? 'font-medium text-danger' : 'text-ink2'}`}>
            <span className="text-ink3">Without {shortDate(r.omitted)}:</span> {NAMES[r.winner]}{r.changed ? ' (differs)' : ''}
          </li>
        ))}
      </ul>
      <SrTable caption="Leave-one-fold-out MAE by model" head={['Omitted fold', 'Winner', ...Object.keys(rows[0].mae).map((m) => NAMES[m as LabModel])]} rows={rows.map((r) => [r.omitted, NAMES[r.winner], ...Object.values(r.mae).map(n1)])} />
    </div>
  )
}

export function RuntimeChart({ cmp, split }: { cmp: LabComparison; split: LabSplit }) {
  const reduce = prefersReducedMotion()
  const rows = runtimeRows(cmp, split)
  const data = rows.map((r) => ({ name: NAMES[r.model], Tuning: r.tuning, Fitting: r.fit, Inference: r.inference }))
  return (
    <div>
      <Frame title="Offline benchmark time by stage" caption="Milliseconds of wall time spent while the benchmark ran, summed over this split's folds. It says nothing about how fast the API responds." summary="Stacked horizontal bars of tuning, fitting and inference milliseconds for each of seven models." height="h-80">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={data} layout="vertical" margin={{ top: 4, right: 16, bottom: 0, left: 8 }}>
            <CartesianGrid horizontal={false} stroke="var(--line)" />
            <XAxis type="number" tick={axis} tickLine={false} axisLine={{ stroke: 'var(--line)' }} unit=" ms" />
            <YAxis type="category" dataKey="name" tick={axis} tickLine={false} axisLine={false} width={132} />
            <Tooltip cursor={{ fill: 'var(--hover)' }} formatter={(v) => `${n1(Number(v))} ms`} contentStyle={{ background: 'var(--panel)', border: '1px solid var(--line)', borderRadius: 12, fontSize: 12 }} />
            <Legend verticalAlign="top" height={24} iconType="square" wrapperStyle={{ fontSize: 12 }} />
            <Bar dataKey="Tuning" stackId="t" fill="var(--accent)" isAnimationActive={!reduce} />
            <Bar dataKey="Fitting" stackId="t" fill="var(--graphite)" isAnimationActive={!reduce} />
            <Bar dataKey="Inference" stackId="t" fill="var(--ink-3)" fillOpacity={0.5} isAnimationActive={!reduce} />
          </BarChart>
        </ResponsiveContainer>
      </Frame>
      <SrTable caption="Benchmark time by stage in milliseconds" head={['Model', 'Tuning', 'Fitting', 'Inference', 'Total']} rows={rows.map((r) => [NAMES[r.model], n1(r.tuning), n1(r.fit), n1(r.inference), n1(r.total)])} />
    </div>
  )
}
