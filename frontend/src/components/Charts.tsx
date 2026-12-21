import { Area, AreaChart, Bar, BarChart, CartesianGrid, Cell, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import type { Kpis, Timeseries } from '../api/types'
import { addDays, isPartialBucket, longDate, monthYear, shortDate } from '../lib/dates'
import { formatBRL, formatInt } from '../lib/format'
import { metric, type Metric, type MetricKey } from '../lib/metrics'
import { prefersReducedMotion } from '../lib/motion'

interface Point { label: string; range: string; partial: boolean; gmv: number; gmvText: string; orders: number; metrics: Kpis }

export function toPoints(ts: Timeseries): Point[] {
  return ts.buckets.map((b) => {
    const last = addDays(b.end_date, -1)
    return {
      label: ts.grain === 'month' ? monthYear(b.start_date) : shortDate(b.start_date),
      range: b.start_date === last ? longDate(b.start_date) : `${longDate(b.start_date)} to ${longDate(last)}`,
      partial: isPartialBucket(b, ts.grain),
      gmv: Number(b.metrics.gmv_brl), gmvText: formatBRL(b.metrics.gmv_brl), orders: b.metrics.orders_placed, metrics: b.metrics,
    }
  })
}

const axis = { fontSize: 11, fill: 'var(--ink-3)' }

function Tip({ active, payload, m }: { active?: boolean; payload?: { payload: Point }[]; m: Metric }) {
  const p = payload?.[0]?.payload
  if (!active || !p) return null
  return (
    <div className="rounded-[12px] border border-line bg-panel px-3 py-2 text-xs shadow-[var(--shadow-float)]">
      <p className="m-0 font-medium text-ink">{p.range}</p>
      <p className="num m-0 mt-1 text-[15px] font-medium text-ink">{m.value(p.metrics)}</p>
      <p className="num m-0 mt-0.5 text-ink3">{m.note(p.metrics)}</p>
      {p.partial && <p className="m-0 mt-1 text-ink3">Partial period, clipped to the selected range</p>}
    </div>
  )
}

function Frame({ title, total, caption, children, summary }: { title: string; total: string; caption: string; children: React.ReactNode; summary: string }) {
  return (
    <figure className="m-0 min-w-0">
      <figcaption className="mb-3">
        <h3 className="m-0 text-[15px] font-medium">{title}</h3>
        <p className="num m-0 mt-0.5 text-[13px] text-ink3"><span className="font-medium text-ink2">{total}</span> {caption}</p>
      </figcaption>
      <div role="img" aria-label={summary} className="h-56 w-full">{children}</div>
    </figure>
  )
}

/** One bucketed chart of any headline metric, drawn with the mark its kind calls for. */
function MetricChart({ data, m, unit, total, color }: { data: Point[]; m: Metric; unit: string; total: string; color: string }) {
  const reduce = prefersReducedMotion()
  const rows = data.map((d) => ({ ...d, v: m.series(d.metrics) }))
  const common = { data: rows, margin: { top: 8, right: 8, bottom: 0, left: 0 } }
  const xAxis = <XAxis dataKey="label" tick={axis} tickLine={false} axisLine={{ stroke: 'var(--line)' }} minTickGap={28} tickMargin={8} />
  const yAxis = <YAxis tick={axis} tickLine={false} axisLine={false} width={m.mark === 'bar' ? 44 : 60} tickFormatter={m.axis} allowDecimals={m.mark !== 'bar'} domain={m.mark === 'line' ? ['auto', 'auto'] : [0, 'auto']} />
  const grid = <CartesianGrid vertical={false} stroke="var(--line)" />
  const tip = <Tooltip cursor={m.mark === 'bar' ? { fill: 'var(--hover)' } : { stroke: 'var(--ink-3)', strokeDasharray: '3 3' }} content={<Tip m={m} />} />
  const dot = { r: 4, stroke: 'var(--panel)', strokeWidth: 2 }
  const kind = m.mark === 'bar' ? 'Bar' : m.mark === 'area' ? 'Area' : 'Line'
  const gaps = rows.some((r) => r.v === null) ? ' Gaps mark periods where the metric is unavailable.' : ''
  return (
    <Frame title={m.short} total={total} caption={`${m.additive ? 'total' : 'for the range'}, ${unit} buckets`} summary={`${kind} chart of ${unit} ${m.label.replace(/^./, (c) => c.toLowerCase())}, ${rows.length} periods. ${m.additive ? 'Total' : 'Range value'} ${total}.${gaps}`}>
      <ResponsiveContainer width="100%" height="100%">
        {m.mark === 'bar' ? (
          <BarChart {...common} barCategoryGap="22%">
            {grid}{xAxis}{yAxis}{tip}
            <Bar dataKey="v" radius={[3, 3, 0, 0]} isAnimationActive={!reduce} animationDuration={600}>
              {rows.map((d, i) => <Cell key={i} fill={color} fillOpacity={d.partial ? 0.4 : 0.9} />)}
            </Bar>
          </BarChart>
        ) : m.mark === 'area' ? (
          <AreaChart {...common}>
            <defs>
              <linearGradient id={`fill-${m.key}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" stopColor={color} stopOpacity={0.18} /><stop offset="1" stopColor={color} stopOpacity={0.02} />
              </linearGradient>
            </defs>
            {grid}{xAxis}{yAxis}{tip}
            <Area type="monotone" dataKey="v" stroke={color} strokeWidth={2} fill={`url(#fill-${m.key})`} isAnimationActive={!reduce} animationDuration={700} activeDot={dot} />
          </AreaChart>
        ) : (
          <LineChart {...common}>
            {grid}{xAxis}{yAxis}{tip}
            <Line type="monotone" dataKey="v" stroke={color} strokeWidth={2} dot={rows.length <= 16 ? { r: 2.5, fill: color, strokeWidth: 0 } : false} connectNulls={false} isAnimationActive={!reduce} animationDuration={700} activeDot={dot} />
          </LineChart>
        )}
      </ResponsiveContainer>
    </Frame>
  )
}

/**
 * History: the selected metric in the accent colour, beside a context series (order volume, or GMV when orders is the
 * selected metric) in graphite. Colour follows the role, never the metric.
 */
export function Charts({ ts, summary, selected = 'gmv_brl' }: { ts: Timeseries; summary: Kpis; selected?: MetricKey }) {
  const data = toPoints(ts)
  const unit = ts.grain === 'day' ? 'daily' : ts.grain === 'week' ? 'weekly' : 'monthly'
  const main = metric(selected)
  const context = metric(selected === 'orders_placed' ? 'gmv_brl' : 'orders_placed')
  const total = (m: Metric) => (m.key === 'gmv_brl' ? formatBRL(summary.gmv_brl) : m.value(summary))
  return (
    <div className="grid gap-8 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
      <MetricChart data={data} m={main} unit={unit} total={total(main)} color="var(--accent)" />
      <MetricChart data={data} m={context} unit={unit} total={total(context)} color="var(--graphite)" />
      {/* The wrapper carries sr-only: table layout ignores width and overflow on a <table>, so a bare one leaves blank scroll. */}
      <div className="sr-only">
        <table>
          <caption>Timeseries data</caption>
          <thead><tr><th>Period</th><th>GMV</th><th>Orders placed</th>{main.key !== 'gmv_brl' && main.key !== 'orders_placed' && <th>{main.label}</th>}</tr></thead>
          <tbody>{data.map((d) => <tr key={d.range}><td>{d.range}</td><td>{d.gmvText}</td><td>{formatInt(d.orders)}</td>{main.key !== 'gmv_brl' && main.key !== 'orders_placed' && <td>{main.value(d.metrics)}</td>}</tr>)}</tbody>
        </table>
      </div>
    </div>
  )
}
