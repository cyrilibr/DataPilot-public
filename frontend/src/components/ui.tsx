import * as motion from 'motion/react-m'
import { useId, useLayoutEffect, useState, type ReactNode, type RefObject } from 'react'
import { capture, EASE } from '../lib/motion'

/** Content width of `ref`, following resizes. `fallback` stands in where layout is unavailable (jsdom reports 0). */
export function useWidth(ref: RefObject<HTMLElement | null>, fallback: number) {
  const [w, setW] = useState(0)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    setW(el.clientWidth)
    const ro = new ResizeObserver(() => setW(el.clientWidth))
    ro.observe(el)
    return () => ro.disconnect()
  }, [ref])
  return w || fallback
}
import type { ApiError } from '../api/errors'

const base = { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true } as const
export const Icons = {
  overview: <svg {...base}><path d="M4 20V10M10 20V4M16 20v-7M22 20H2" /></svg>,
  forecast: <svg {...base}><path d="M3 17l5-6 4 3 5-7" /><path d="M17 7h4v4" strokeDasharray="2 3" /></svg>,
  copilot: <svg {...base}><path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8z" /><path d="M19 15l.7 1.8L21.5 17.5l-1.8.7L19 20l-.7-1.8-1.8-.7 1.8-.7z" /></svg>,
  quality: <svg {...base}><path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z" /><path d="M9 12l2 2 4-4" /></svg>,
  catalog: <svg {...base}><path d="M5 4h11a3 3 0 013 3v13H8a3 3 0 01-3-3z" /><path d="M5 17a3 3 0 013-3h11" /><path d="M9 8h6" /></svg>,
  sun: <svg {...base}><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></svg>,
  moon: <svg {...base}><path d="M20 14.5A8 8 0 019.5 4a8 8 0 1010.5 10.5z" /></svg>,
  alert: <svg {...base} width={22} height={22}><circle cx="12" cy="12" r="9" /><path d="M12 7.5v5.5M12 16.5h.01" /></svg>,
  cloud: <svg {...base} width={22} height={22}><path d="M7 18a4 4 0 01-.5-8A5.5 5.5 0 0117 8.5 4.8 4.8 0 0117.5 18z" /><path d="M4 4l16 16" /></svg>,
  empty: <svg {...base} width={22} height={22}><path d="M4 20h16M7 20V12M12 20V8M17 20v-5" strokeDasharray="1 3" /></svg>,
  engineering: <svg {...base}><rect x="3" y="4" width="18" height="4.5" rx="1.5" /><rect x="3" y="15.5" width="18" height="4.5" rx="1.5" /><path d="M8 8.5v7M16 8.5v7" /></svg>,
  monitoring: <svg {...base}><path d="M3 12h4l2.5-6 5 12 2.5-6h4" /></svg>,
  search: <svg {...base} width={16} height={16}><circle cx="11" cy="11" r="6.5" /><path d="M20 20l-4.2-4.2" /></svg>,
  menu: <svg {...base}><path d="M4 7h16M4 12h16M4 17h10" /></svg>,
  close: <svg {...base}><path d="M6 6l12 12M18 6L6 18" /></svg>,
  panel: <svg {...base}><rect x="3" y="4" width="18" height="16" rx="2.5" /><path d="M14.5 4v16" /></svg>,
  arrow: <svg {...base} width={16} height={16}><path d="M9 6l6 6-6 6" /></svg>,
  plotted: <svg {...base} width={13} height={13} strokeWidth={2}><path d="M3 17l5-6 4 3 6-8" /></svg>,
}

/** Return focus to `el`; if it is gone, hidden or inert, fall back to the workspace so focus never drops to the body. */
export function restoreFocus(el: HTMLElement | null | undefined) {
  el?.focus()
  if (!el || document.activeElement !== el) document.getElementById('main')?.focus({ preventScroll: true })
}

/** A titled region of a workspace. One surface level: hairline border, no shadow stack. */
export function Panel({ title, description, actions, children, className = '' }: {
  title: string; description?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string
}) {
  return (
    <motion.section aria-label={title} initial={capture ? false : { opacity: 0, y: 14 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.7, ease: EASE }} className={`surface min-w-0 rounded-[14px] p-4 md:px-6 md:py-5 ${className}`}>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <h2 className="m-0 text-[16px] font-medium tracking-[-0.02em]">{title}</h2>
          {description && <p className="m-0 mt-1 max-w-[96ch] text-[13px] leading-relaxed text-ink3">{description}</p>}
        </div>
        {actions}
      </div>
      {children}
    </motion.section>
  )
}

/** Status, as plain text with a small mark. Never a pill: `dashed` draws the mark as a dashed stroke for planned or documentation-derived status. `dashed` marks documentation-derived or planned status, matching the provenance strokes. */
export function Chip({ children, tone = 'neutral', dashed }: { children: ReactNode; tone?: 'neutral' | 'accent' | 'caution'; dashed?: boolean }) {
  const dot = tone === 'accent' ? 'bg-accent' : tone === 'caution' ? 'bg-caution' : 'bg-ink3'
  return (
    <span className={`inline-flex max-w-full items-center gap-2 text-[13px] font-medium leading-snug ${tone === 'accent' ? 'text-accent' : tone === 'caution' ? 'text-caution' : 'text-ink2'}`}>
      {dashed ? <span aria-hidden className="w-3 shrink-0 border-t-[1.5px] border-dashed border-current opacity-70" /> : <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${dot}`} />}
      <span className="min-w-0 break-words">{children}</span>
    </span>
  )
}

/** Radio-group segmented control. Native radios give arrow-key navigation for free. */
export function Segmented<T extends string>({ label, value, options, onChange }: {
  label: string; value: T | null; options: { value: T; label: string }[]; onChange: (v: T) => void
}) {
  const name = useId()
  return (
    <fieldset className="m-0 min-w-0 border-0 p-0">
      <legend className="sr-only">{label}</legend>
      <div className="relative inline-flex rounded-[10px] bg-sunken p-[3px] shadow-[inset_0_1px_2px_rgb(26_36_49/0.06)]">
        {options.map((o) => (
          <label key={o.value} className="relative cursor-pointer rounded-lg has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent">
            <input type="radio" name={name} value={o.value} checked={value === o.value} onChange={() => onChange(o.value)} className="peer sr-only" />
            {value === o.value && (
              <motion.span layoutId={`seg-${name}`} className="absolute inset-0 rounded-[8px] bg-panel shadow-[inset_0_1px_0_var(--rim),0_1px_2px_rgb(26_36_49/0.12),0_2px_6px_-2px_rgb(26_36_49/0.1)]" transition={{ type: 'spring', stiffness: 420, damping: 36 }} />
            )}
            <span className={`relative block px-2.5 py-[5px] text-[13px] md:px-3 font-medium transition-colors ${value === o.value ? 'text-ink' : 'text-ink2 hover:text-ink'}`}>{o.label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  )
}

export function Skeleton({ className = '' }: { className?: string }) {
  return <div className={`skeleton ${className}`} aria-hidden />
}

export type StateKind = 'error' | 'unavailable' | 'empty'
const copy: Record<StateKind, { icon: ReactNode; title: string }> = {
  error: { icon: Icons.alert, title: 'Something went wrong' },
  unavailable: { icon: Icons.cloud, title: 'Analytics are unavailable' },
  empty: { icon: Icons.empty, title: 'No data for this period' },
}

/** `level` is the heading level of the title: 3 under a panel's h2 (the default), 2 where the state stands in for the section itself. */
export function StateMessage({ kind, title, message, requestId, onRetry, compact, level = 3 }: {
  kind: StateKind; title?: string; message?: string; requestId?: string; onRetry?: () => void; compact?: boolean; level?: 1 | 2 | 3
}) {
  const c = copy[kind]
  const Heading = `h${level}` as const
  return (
    <div role={kind === 'empty' ? 'status' : 'alert'} className={`flex flex-col items-center justify-center gap-2 text-center ${compact ? 'min-h-48 py-8' : 'min-h-80 py-16'}`}>
      <span className={kind === 'empty' ? 'text-ink3' : 'text-ink2'}>{c.icon}</span>
      <Heading className="text-[15px] font-medium text-ink">{title ?? c.title}</Heading>
      {message && <p className="max-w-sm text-[13px] leading-relaxed text-ink3">{message}</p>}
      {requestId && <p className="num text-xs text-ink3">Request ID {requestId}</p>}
      {onRetry && (
        <button onClick={onRetry} className="mt-2 rounded-[10px] bg-accent px-4 py-1.5 text-[13px] font-medium text-accentink transition hover:brightness-110 active:scale-[0.97]">
          Try again
        </button>
      )}
    </div>
  )
}

export function errorState(e: ApiError): { kind: StateKind; message: string } {
  if (e.code === 'VALIDATION_ERROR') return { kind: 'error', message: `${e.message} Adjust the date range and try again.` }
  if (e.unavailable) return { kind: 'unavailable', message: e.code === 'NETWORK_ERROR' ? 'The DataPilot API could not be reached. Check that it is running, then try again.' : `${e.message} This is usually temporary.` }
  return { kind: 'error', message: e.message }
}

/** Overview shows two charts side by side. The Lab shows one full-width chart, so it asks for `single` with the chart's own height. */
export function ChartSkeleton({ single, height = 'h-72' }: { single?: boolean; height?: string }) {
  return single ? (
    <div role="status" aria-busy="true" aria-label="Loading chart"><Skeleton className="h-4 w-56" /><Skeleton className="mt-2 h-3 w-80 max-w-full" /><Skeleton className={`mt-5 w-full ${height}`} /></div>
  ) : (
    <div role="status" aria-busy="true" aria-label="Loading charts" className="grid gap-10 lg:grid-cols-2">
      {[0, 1].map((i) => <div key={i}><Skeleton className="h-4 w-40" /><Skeleton className="mt-2 h-3 w-28" /><Skeleton className="mt-5 h-64 w-full" /></div>)}
    </div>
  )
}

