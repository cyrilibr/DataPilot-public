import { useState, type ReactNode } from 'react'
import type { LabBacktest, LabComparison } from '../api/lab-types'
import { longDate } from '../lib/dates'
import { NAMES } from '../lib/labText'

const n1 = (v: number) => v.toLocaleString('en-US', { maximumFractionDigits: 1 })
const cfg = (c: Record<string, unknown>) => (Object.keys(c).length ? Object.entries(c).map(([k, v]) => `${k} ${JSON.stringify(v)}`).join(', ') : 'none')
const th = 'whitespace-nowrap px-3 py-2 text-left text-xs font-medium text-ink3'
const td = 'num px-3 py-2 align-top text-[13px]'

function Disclosure({ title, hint, children, open }: { title: string; hint: string; children: ReactNode; open?: boolean }) {
  return (
    <details open={open} className="group border-b border-line py-1 last:border-0">
      <summary className="flex cursor-pointer list-none flex-wrap items-baseline gap-x-3 rounded-lg px-1 py-3 text-[15px] font-medium hover:bg-hover [&::-webkit-details-marker]:hidden">
        <span aria-hidden className="inline-block text-ink3 transition-transform group-open:rotate-90">›</span>{title}
        <span className="text-[13px] font-normal text-ink3">{hint}</span>
      </summary>
      <div className="px-1 pb-4 pt-1">{children}</div>
    </details>
  )
}
const Pairs = ({ rows }: { rows: [string, string][] }) => (
  <dl className="m-0 grid gap-px overflow-hidden rounded-[12px] bg-line sm:grid-cols-2">
    {rows.map(([k, v]) => <div key={k} className="min-w-0 bg-panel px-4 py-2.5"><dt className="text-xs text-ink3">{k}</dt><dd className="num m-0 mt-0.5 text-[13px] [overflow-wrap:anywhere]">{v}</dd></div>)}
  </dl>
)

export function Inspector({ cmp, bt }: { cmp: LabComparison; bt: LabBacktest }) {
  const [filter, setFilter] = useState('')
  const s = cmp.manifest.settings as Record<string, unknown>
  const grid = ((s.models as Record<string, Record<string, unknown>[]>)[bt.model] ?? [])
  const pk = Object.entries(cmp.manifest.packages).filter(([k]) => k.toLowerCase().includes(filter.trim().toLowerCase()))
  const id = cmp.identity
  return (
    <div>
      <Disclosure open title="Fold configurations" hint={`${NAMES[bt.model]}: training length, chosen setting and inner validation scores`}>
        {grid.length > 1 ? <p className="m-0 mb-3 max-w-[70ch] text-[13px] text-ink3">The setting with the lowest inner score (first on ties) is chosen using only weeks before each cutoff. Candidates: {grid.map((g, i) => `${i + 1}. ${cfg(g)}`).join('; ')}.</p> : <p className="m-0 mb-3 text-[13px] text-ink3">This model has one fixed setting, so there is no tuning and no inner scores.</p>}
        <div role="region" aria-label="Fold configurations table" tabIndex={0} className="overflow-x-auto rounded-lg">
          <table className="w-full border-collapse">
            <caption className="sr-only">Per-fold training, configuration, inner scores and timing for {NAMES[bt.model]}</caption>
            <thead><tr className="border-b border-line">{['Fold', 'Cutoff', 'Train weeks', 'Chosen setting', 'Inner origins (weeks)', 'Inner MAE per candidate', 'Tuning ms', 'Fit ms', 'Inference ms'].map((h) => <th key={h} scope="col" className={th}>{h}</th>)}</tr></thead>
            <tbody>
              {bt.folds.map((f, i) => (
                <tr key={f.cutoff} className="border-b border-line last:border-0">
                  <th scope="row" className={`${td} font-medium`}>{i + 1}</th>
                  <td className={`${td} whitespace-nowrap`}>{longDate(f.cutoff)}</td><td className={td}>{f.train_weeks}</td><td className={`${td} whitespace-nowrap`}>{cfg(f.config)}</td>
                  <td className={td}>{f.inner_origins.length ? f.inner_origins.join(', ') : 'none'}</td>
                  <td className={td}>{f.inner_mae.length ? f.inner_mae.map((m, j) => <span key={j} className="mr-3 whitespace-nowrap">{j + 1}: {n1(m)}{cfg(grid[j] ?? {}) === cfg(f.config) ? ' (chosen)' : ''}</span>) : 'none'}</td>
                  <td className={td}>{n1(f.timing.tuning_ms)}</td><td className={td}>{n1(f.timing.fit_ms)}</td><td className={td}>{n1(f.timing.inference_ms)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Disclosure>
      <Disclosure title="Protocol" hint="Frozen settings shared by every model">
        <Pairs rows={[
          ['Benchmark', String(s.benchmark)], ['Horizon', `${s.horizon} weeks`], ['Minimum training', `${s.min_train} weeks`], ['Step between folds', `${s.step} weeks`],
          ['Inner folds', `up to ${s.max_inner_folds}, at least ${s.min_inner} training weeks`], ['Selection', String(s.selection)], ['Interval target', `${Number(s.interval_target) * 100}%`],
          ['Interval method', String(s.interval_method)], ['Calibration needed', `${s.interval_min_folds} earlier folds`], ['Exploratory tail', String(s.tail)], ['Sensitivity', String(s.sensitivity)],
          ['Seed and threads', `${s.seed}, ${s.threads}`],
        ]} />
      </Disclosure>
      <Disclosure title="Provenance" hint="Identity of the run and the machine that produced it">
        <Pairs rows={[
          ['Run ID', id.run_id], ['Revision (evaluator)', id.revision_sha256], ['Dataset version', id.dataset_version], ['Source', id.source],
          ['Protocol commit', cmp.manifest.protocol_commit], ['Reference', String(s.reference)], ['Python', cmp.manifest.python], ['Machine', cmp.manifest.machine],
        ]} />
      </Disclosure>
      <Disclosure title="Package versions" hint={`${Object.keys(cmp.manifest.packages).length} installed distributions in the benchmark environment`}>
        <label className="mb-3 flex items-center gap-2 text-[13px] text-ink3">
          Filter
          <input type="search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="numpy" className="h-8 w-48 rounded-lg border border-line bg-panel px-2 text-[13px] text-ink" />
        </label>
        {pk.length ? (
          <ul className="num m-0 grid max-h-64 list-none grid-cols-1 gap-x-6 overflow-y-auto p-0 text-[13px] sm:grid-cols-2 lg:grid-cols-3" tabIndex={0} aria-label="Package versions">
            {pk.map(([k, v]) => <li key={k} className="flex justify-between gap-3 border-b border-line py-1.5"><span className="truncate">{k}</span><span className="text-ink3">{v}</span></li>)}
          </ul>
        ) : <p role="status" className="m-0 text-[13px] text-ink3">No package matches that filter.</p>}
      </Disclosure>
    </div>
  )
}
