import { useRef } from 'react'
import type { CopilotTable } from '../api/copilot-types'
import { shortDate } from '../lib/dates'
import { CATALOG, formatCell } from '../lib/copilot'
import { formatCategory } from '../lib/format'
import { useWidth } from './ui'

/** A round upper bound for the axis: 1, 2 or 5 times a power of ten. */
const niceMax = (v: number) => {
  if (v <= 0) return 1
  const p = 10 ** Math.floor(Math.log10(v))
  return ([1, 2, 5, 10].find((s) => s * p >= v) ?? 10) * p
}

const H = 220, L = 64, R = 16, T = 12, B = 30, PAD = 14

/**
 * One series drawn as declared by the contract: x is the bucket start, y is `value`, with no smoothing or extrapolation.
 * The axis starts at zero. An unavailable bucket (null) is a gap, never a zero. The cited bucket carries a ring.
 */
export function SeriesLine({ table, cited, template }: { table: CopilotTable; cited: number | null; template: string }) {
  const box = useRef<HTMLDivElement>(null)
  const w = useWidth(box, 640)
  const m = table.measure
  const vi = table.columns.findIndex((c) => c.name === 'value')
  const vals = table.rows.map((r) => (r[vi] === null ? null : Number(r[vi])))
  const top = niceMax(Math.max(0, ...vals.filter((v): v is number => v !== null)))
  const n = vals.length
  const x = (i: number) => L + PAD + (n === 1 ? (w - L - R - 2 * PAD) / 2 : (i * (w - L - R - 2 * PAD)) / (n - 1))
  const y = (v: number) => T + (1 - v / top) * (H - T - B)
  const fmt = (v: number) => formatCell(m, String(m.unit === 'orders' || m.unit === 'items' ? v : v.toFixed(2)))
  const ticks = [0, top / 2, top]
  const every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor((w - L - R - 2 * PAD) / 84))))
  // Consecutive available buckets form one path; a null ends it.
  const paths: string[] = []
  let open = false
  vals.forEach((v, i) => { if (v === null) { open = false } else { paths.push(`${open ? 'L' : 'M'}${x(i)} ${y(v)}`); open = true } })
  const present = vals.filter((v): v is number => v !== null)
  const summary = `${CATALOG[m.metric].name} by ${template}: ${n} ${n === 1 ? 'bucket' : 'buckets'} from ${table.rows[0][0]} to ${table.rows[n - 1][1]} (excluded). ${present.length ? `Highest ${fmt(Math.max(...present))}, lowest ${fmt(Math.min(...present))}.` : ''}${present.length < n ? ` ${n - present.length} unavailable.` : ''} The table holds every value.`

  return (
    <div ref={box} className="min-w-0">
      <svg role="img" aria-label={summary} width={w} height={H} viewBox={`0 0 ${w} ${H}`} className="block max-w-full overflow-visible">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={L} x2={w - R} y1={y(t)} y2={y(t)} stroke="var(--line)" strokeDasharray={t === 0 ? undefined : '2 4'} />
            <text x={L - 10} y={y(t) + 4} textAnchor="end" fontSize="11" fill="var(--ink-3)" className="num">{fmt(t)}</text>
          </g>
        ))}
        {vals.map((_, i) => i % every === 0 && <text key={i} x={x(i)} y={H - 8} textAnchor="middle" fontSize="11" fill="var(--ink-3)">{shortDate(String(table.rows[i][0]))}</text>)}
        <path d={paths.join(' ')} fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
        {vals.map((v, i) => v !== null && (
          <g key={i}>
            {i === cited && <circle cx={x(i)} cy={y(v)} r="8" fill="none" stroke="var(--accent)" strokeWidth="1.5" />}
            <circle cx={x(i)} cy={y(v)} r="3.5" fill="var(--panel)" stroke="var(--accent)" strokeWidth="2"><title>{`${table.rows[i][0]} to ${table.rows[i][1]}: ${fmt(v)}`}</title></circle>
          </g>
        ))}
      </svg>
    </div>
  )
}

/** A ranking as zero-based bars. The order is the reported order. Values are text, so the bars add no information of their own. */
export function RankBars({ table, cited }: { table: CopilotTable; cited: number | null }) {
  const vi = table.columns.findIndex((c) => c.name === 'value')
  const nums = table.rows.map((r) => Number(r[vi]))
  const max = Math.max(...nums, 0)
  return (
    <ol className="m-0 grid list-none gap-2.5 p-0" aria-label="Categories in reported order">
      {table.rows.map((r, i) => (
        <li key={String(r[0])} className="grid grid-cols-[minmax(0,10rem)_minmax(0,1fr)_auto] items-center gap-x-3 text-[13px] @max-md:grid-cols-[minmax(0,1fr)_auto]">
          <span className={`truncate ${i === cited ? 'font-medium' : ''}`} title={String(r[1])}>
            <span className="num mr-2 text-ink3">{i + 1}</span>{formatCategory(String(r[1]))}
          </span>
          <span aria-hidden className="h-2.5 rounded-full bg-sunken @max-md:order-last @max-md:col-span-2">
            <span className="block h-full rounded-full bg-accent" style={{ width: `${max === 0 ? 0 : (nums[i] / max) * 100}%` }} />
          </span>
          <span className="num font-medium">{formatCell(table.measure, r[vi])}</span>
        </li>
      ))}
    </ol>
  )
}
