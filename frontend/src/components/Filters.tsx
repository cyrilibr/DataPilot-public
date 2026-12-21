import { useState } from 'react'
import type { Dataset, Grain } from '../api/types'
import { addDays, diffDays, validateInclusive } from '../lib/dates'
import type { Range } from '../state/useDashboard'
import { Segmented } from './ui'

const PRESETS = [
  { value: '30', label: '30 days', days: 30 },
  { value: '90', label: '90 days', days: 90 },
  { value: '180', label: '6 months', days: 180 },
  { value: '365', label: '12 months', days: 365 },
]

export function presetRange(coverage: Dataset['coverage'], days: number): Range {
  const endInclusive = addDays(coverage.end_date, -1)
  const start = addDays(coverage.end_date, -days)
  return { start: start < coverage.start_date ? coverage.start_date : start, endInclusive }
}

export function Filters({ coverage, range, grain, onRange, onGrain }: {
  coverage: Dataset['coverage']; range: Range; grain: Grain; onRange: (r: Range) => void; onGrain: (g: Grain) => void
}) {
  // Draft values stay local until valid; remounting (key) resets them when a preset changes the range.
  const [draft, setDraft] = useState(range)
  const error = validateInclusive(draft.start, draft.endInclusive, coverage)
  const current = PRESETS.find((p) => { const r = presetRange(coverage, p.days); return r.start === range.start && r.endInclusive === range.endInclusive })
  const min = coverage.start_date
  const max = addDays(coverage.end_date, -1)

  const edit = (next: Range) => {
    setDraft(next)
    if (!validateInclusive(next.start, next.endInclusive, coverage)) onRange(next)
  }
  const dateInput = 'num h-8 rounded-lg border border-line bg-panel px-2.5 text-[13px] text-ink transition focus-visible:border-accent aria-[invalid=true]:border-danger'

  return (
    <section aria-label="Filters" className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <label className="flex items-center gap-2 text-xs font-medium text-ink3">
          From
          <input type="date" className={dateInput} value={draft.start} min={min} max={max} aria-invalid={!!error} aria-describedby={error ? 'range-error' : undefined} onChange={(e) => edit({ ...draft, start: e.target.value })} />
        </label>
        <label className="flex items-center gap-2 text-xs font-medium text-ink3">
          To
          <input type="date" className={dateInput} value={draft.endInclusive} min={min} max={max} aria-invalid={!!error} aria-describedby={error ? 'range-error' : undefined} onChange={(e) => edit({ ...draft, endInclusive: e.target.value })} />
        </label>
      </div>
      <Segmented label="Quick range" value={current?.value ?? null} options={PRESETS} onChange={(v) => { const r = presetRange(coverage, +v); setDraft(r); onRange(r) }} />
      <Segmented label="Time granularity" value={grain} options={[{ value: 'day', label: 'Day' }, { value: 'week', label: 'Week' }, { value: 'month', label: 'Month' }]} onChange={onGrain} />
      <p id="range-error" role="alert" className="m-0 basis-full text-[13px] text-danger empty:hidden">{error}</p>
      <p className="sr-only" aria-live="polite">{!error && `Showing ${diffDays(range.start, addDays(range.endInclusive, 1))} days`}</p>
    </section>
  )
}
