import * as motion from 'motion/react-m'
import type { Categories as Cats } from '../api/types'
import { formatBRL, formatCategory, formatInt } from '../lib/format'
import { PAGE_SIZES } from '../state/useDashboard'
import { Skeleton } from './ui'

export function CategorySkeleton() {
  return (
    <div role="status" aria-busy="true" aria-label="Loading categories" className="grid gap-4">
      {Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-9 w-full" />)}
    </div>
  )
}

export function CategoryRanking({ data, onPage, pageSize, onPageSize, inspected, onInspect }: {
  data: Cats; onPage: (p: number) => void; pageSize: number; onPageSize: (n: number) => void
  inspected?: string; onInspect?: (code: string) => void
}) {
  const first = (data.page - 1) * data.page_size
  const top = Math.max(...data.items.map((i) => Number(i.gmv_brl)), 1)
  const hasNext = data.page * data.page_size < data.total_items
  const btn = 'rounded-lg border border-line bg-panel px-3.5 py-1.5 text-[13px] font-medium text-ink transition hover:border-edge hover:bg-hover active:scale-95 disabled:pointer-events-none disabled:opacity-40'
  return (
    <div>
      <ol start={first + 1} className="m-0 list-none p-0">
        {data.items.map((c, i) => (
          <li key={c.category_code} className={`relative grid grid-cols-[1.5rem_1fr_auto] items-center gap-x-3 gap-y-1.5 border-b border-line px-2 py-3 transition-colors md:grid-cols-[1.75rem_minmax(0,14rem)_1fr_7rem_6rem] ${onInspect ? 'hover:bg-hover' : ''} ${inspected === c.category_code ? 'bg-accentsoft/60' : ''}`}>
            {inspected === c.category_code && <span aria-hidden className="absolute inset-y-2 left-0 w-[3px] rounded-full bg-accent" />}
            {onInspect && (
              <button type="button" aria-pressed={inspected === c.category_code} aria-label={`${formatCategory(c.category_label)}: show evidence`} onClick={() => onInspect(c.category_code)} className="absolute inset-0 cursor-pointer rounded-lg focus-visible:-outline-offset-2" />
            )}
            <span className="num text-[13px] text-ink3">{first + i + 1}</span>
            <span className="truncate text-[14px] font-medium" title={c.category_label}>{formatCategory(c.category_label)}</span>
            <span className="num text-right text-[14px] font-medium md:order-4">{formatBRL(c.gmv_brl)}</span>
            <span className="col-span-3 col-start-1 h-1.5 overflow-hidden rounded-full bg-hover md:order-3 md:col-span-1 md:col-start-auto" aria-hidden>
              <motion.span className="block h-full origin-left rounded-full bg-accent" initial={{ scaleX: 0 }} animate={{ scaleX: Number(c.gmv_brl) / top }} transition={{ duration: 0.6, ease: [0.2, 0.8, 0.2, 1], delay: i * 0.02 }} style={{ width: '100%' }} />
            </span>
            <span className="num hidden text-right text-[13px] text-ink3 md:order-5 md:block">{formatInt(c.items_sold)} items</span>
          </li>
        ))}
      </ol>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <p className="num m-0 text-[13px] text-ink3" aria-live="polite">Showing {first + 1} to {first + data.items.length} of {formatInt(data.total_items)} categories</p>
        <div className="flex items-center gap-2">
          <label className="flex items-center gap-2 text-[13px] text-ink3">
            Rows
            <select value={pageSize} onChange={(e) => onPageSize(+e.target.value)} className="h-8 rounded-lg border border-line bg-panel px-2 text-[13px] text-ink">
              {PAGE_SIZES.map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
          <button className={btn} disabled={data.page <= 1} onClick={() => onPage(data.page - 1)}>Previous</button>
          <button className={btn} disabled={!hasNext} onClick={() => onPage(data.page + 1)}>Next</button>
        </div>
      </div>
    </div>
  )
}
