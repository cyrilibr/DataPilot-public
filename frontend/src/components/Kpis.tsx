import * as motion from 'motion/react-m'
import type { Kpis } from '../api/types'
import { METRICS, type MetricKey } from '../lib/metrics'
import { capture, EASE } from '../lib/motion'
import { Icons, Skeleton } from './ui'

function Value({ text, className, exact }: { text: string; className: string; exact?: string }) {
  // Re-keying plays a short fade when the figure changes after a filter change.
  return <motion.p key={text} initial={{ opacity: 0, y: 3 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.25 }} title={exact} className={`num m-0 ${className} ${text === 'Unavailable' ? 'text-ink3' : 'text-ink'}`}>{text}</motion.p>
}

export function KpiSkeleton() {
  return (
    <div className="grid grid-cols-2 gap-2 md:grid-cols-4" aria-busy="true" aria-label="Loading key metrics" role="status">
      {Array.from({ length: 7 }, (_, i) => (
        <div key={i} className={`surface rounded-[12px] px-4 py-3.5 md:px-5 ${i === 0 ? 'col-span-2' : ''}`}>
          <Skeleton className="h-3.5 w-24" /><Skeleton className={`mt-2 ${i === 0 ? 'h-10 w-60 max-w-full' : 'h-6 w-28'}`} /><Skeleton className="mt-2 h-3 w-32" />
        </div>
      ))}
    </div>
  )
}

/**
 * The KPI band. Selecting a figure plots it in History: the plotted figure carries a "Plotted" tag and an underline in the
 * series colour. Inspection is a separate role: the figure the open evidence panel explains carries the bearing, the
 * vertical accent rule with a tint that also marks inspected category rows and the panel's title.
 * The button overlays the cell so the definition list stays valid and the figure stays plain text.
 */
export function KpiGrid({ m, selected, inspected, onSelect }: { m: Kpis; selected?: MetricKey; inspected?: string; onSelect?: (k: MetricKey) => void }) {
  return (
    // Columns follow the canvas, not the viewport, so a pinned evidence panel never crushes the band.
    <div className="@container">
    <dl className="m-0 grid grid-cols-2 gap-2 @2xl:grid-cols-4 @4xl:grid-cols-[minmax(0,1.3fr)_repeat(3,minmax(0,1fr))]">
      {METRICS.map((d, i) => {
        const hero = i === 0
        const on = selected === d.key
        const seen = inspected === d.key
        return (
          <motion.div key={d.key} initial={capture ? false : { opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.6, delay: i * 0.05, ease: EASE }} className={`surface group relative min-w-0 overflow-hidden rounded-[12px] px-4 py-3.5 transition-[background,border-color,translate] duration-300 md:px-5 ${hero ? 'col-span-2 @4xl:col-span-1 @4xl:row-span-2 @4xl:flex @4xl:flex-col @4xl:justify-between' : ''} ${seen ? '!border-accent/40 ![background:color-mix(in_srgb,var(--panel),var(--accent)_7%)]' : ''} ${onSelect && !seen ? 'hover:-translate-y-px hover:border-edge' : ''}`}>
            {seen && <span aria-hidden className="absolute inset-y-3 left-0 w-[3px] rounded-r-full bg-accent" />}
            <dt className={`text-[13px] font-medium transition-colors ${on ? 'text-accent' : 'text-ink3'} ${on && onSelect ? 'pr-16' : ''}`}>{d.label}</dt>
            <dd className="m-0 mt-1">
              {/* Visual only: aria-pressed on the button already says which figure is plotted. */}
              {on && onSelect && <span aria-hidden className="absolute right-4 top-3.5 inline-flex items-center gap-1 text-[11px] font-medium leading-[19px] text-accent md:right-5">{Icons.plotted}Plotted</span>}
              <Value text={d.value(m)} exact={d.exact?.(m)} className={hero ? 'display text-[clamp(28px,9cqw,44px)] @2xl:text-[clamp(30px,5.4cqw,44px)] @4xl:text-[clamp(30px,4cqw,44px)]' : 'display text-[22px]'} />
              <p className="num m-0 mt-1 text-xs leading-relaxed text-ink3">{d.note(m)}</p>
              {onSelect && (
                <button
                  type="button"
                  aria-pressed={on}
                  aria-label={`${d.label}: plot in history`}
                  onClick={() => onSelect(d.key)}
                  className="absolute inset-0 cursor-pointer rounded-none focus-visible:-outline-offset-2"
                />
              )}
            </dd>
            {on && <motion.span layoutId="kpi-plotted" aria-hidden className="absolute inset-x-5 bottom-0 h-[2px] rounded-t-full bg-accent" transition={{ type: 'spring', stiffness: 420, damping: 38 }} />}
          </motion.div>
        )
      })}
    </dl>
    </div>
  )
}
