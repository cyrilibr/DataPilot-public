import { useState } from 'react'
import type { CopilotAnswered, CopilotApi, CopilotClarification, CopilotRejected } from '../api/copilot-types'
import { CLARIFY_REASON, COLUMN_LABEL, COMPONENT, CATALOG, describeError, formatCell, hasTie, outcomeWord } from '../lib/copilot'
import { provider } from '../lib/copilotEvidence'
import { originOf } from '../mock/copilot'
import type { Entry } from '../state/useCopilot'
import { RankBars, SeriesLine } from './CopilotCharts'
import { Chip, Segmented, Skeleton, StateMessage } from './ui'

const btn = 'surface rounded-[10px] px-3 py-1.5 text-[13px] font-medium text-ink transition hover:border-edge hover:text-accent active:scale-[0.97]'

/** The result table, always available. The cited row is marked with words as well as colour. */
function ResultTable({ a }: { a: CopilotAnswered }) {
  const t = a.result.table
  const vi = t.columns.findIndex((c) => c.name === 'value')
  const header = (c: { name: string }) => (c.name === 'value' ? CATALOG[t.measure.metric].name : c.name === 'numerator' && t.measure.numerator ? `${COMPONENT[t.measure.numerator] ?? 'Numerator'}` : COLUMN_LABEL[c.name] ?? c.name)
  return (
    <div role="region" aria-label="Result table" tabIndex={0} className="overflow-x-auto rounded-[12px] border border-line">
      <table className="w-full border-collapse">
        <caption className="sr-only">{`${a.answer} Rows are in the reported order.`}</caption>
        <thead>
          <tr className="border-b border-line bg-sunken">
            {t.columns.map((c, i) => <th key={c.name} scope="col" className={`whitespace-nowrap px-3 py-2 text-xs font-medium text-ink3 ${i === 0 ? 'text-left' : i >= 2 || c.name === 'category_label' ? 'text-right' : 'text-left'}`}>{header(c)}</th>)}
          </tr>
        </thead>
        <tbody>
          {t.rows.length === 0 && <tr><td colSpan={t.columns.length} className="px-3 py-3 text-[13px] text-ink3">No rows. No category had eligible items in this interval.</td></tr>}
          {t.rows.map((r, ri) => {
            const hit = a.citation?.row === ri
            return (
              <tr key={ri} data-cited={hit || undefined} className={`border-b border-line last:border-0 ${hit ? 'bg-accentsoft' : ''}`}>
                {r.map((v, ci) => {
                  const col = t.columns[ci]
                  const shown = ci === vi ? formatCell(t.measure, v) : col.name === 'numerator' ? (t.measure.unit === 'BRL' ? formatCell(t.measure, v) : String(v)) : col.name === 'eligible_orders' ? Number(v).toLocaleString('en-US') : String(v)
                  return (
                    <td key={ci} className={`num px-3 py-2 text-[13px] ${ci === vi ? 'font-medium' : ''} ${ci === 0 ? 'text-left' : ci >= 2 || col.name === 'category_label' ? 'text-right' : 'text-left'}`}>
                      {ci === 0 && hit && <span className="sr-only">Cited row. </span>}
                      {shown}
                      {ci === vi && hit && <span aria-hidden className="ml-2 text-[11px] font-medium text-accent">Cited</span>}
                    </td>
                  )
                })}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

/** A total: one figure in its unit, and for a ratio the two components it was computed from. */
function Figure({ a }: { a: CopilotAnswered }) {
  const t = a.result.table
  const row = t.rows[0]
  const m = t.measure
  const ratio = m.numerator && m.denominator
  return (
    <div className="rounded-[12px] border border-line px-5 py-4">
      <p className="m-0 text-[13px] text-ink3">{CATALOG[m.metric].name}</p>
      <p className="num display m-0 mt-1 text-[40px] leading-none [overflow-wrap:anywhere]">{formatCell(m, row[2])}</p>
      {ratio && (
        <p className="num m-0 mt-3 text-[13px] text-ink2">
          {COMPONENT[m.numerator!] ?? m.numerator} {m.unit === 'BRL' ? formatCell(m, row[3]) : String(row[3])} ÷ {COMPONENT[m.denominator!] ?? m.denominator} {Number(row[4]).toLocaleString('en-US')}
        </p>
      )}
    </div>
  )
}

function Result({ a }: { a: CopilotAnswered }) {
  const { result: r } = a
  const kind = r.visualization.kind
  const [view, setView] = useState<'chart' | 'table'>('chart')
  const cited = a.citation?.row ?? null
  const none = kind === 'none'
  const vi = r.table.columns.findIndex((c) => c.name === 'value')
  const nullCount = r.table.rows.filter((row) => row[vi] === null).length
  return (
    <div className="mt-4 grid gap-3">
      {!none && (
        <div className="flex items-center justify-between gap-3">
          <Segmented label="Result view" value={view} options={[{ value: 'chart', label: kind === 'card' ? 'Figure' : 'Chart' }, { value: 'table', label: 'Table' }]} onChange={setView} />
          {r.shape === 'series' && <span className="text-xs text-ink3">One point per {r.evidence.template}</span>}
        </div>
      )}
      {(none || view === 'table') ? <ResultTable a={a} /> : kind === 'card' ? <Figure a={a} /> : kind === 'line' ? <SeriesLine table={r.table} cited={cited} template={r.evidence.template} /> : <RankBars table={r.table} cited={cited} />}
      {none && (
        <p className="m-0 text-[13px] leading-relaxed text-ink2">
          {r.shape === 'rank' ? 'No chart: no category had eligible items in this interval.' : 'No chart: every value is unavailable because no order was eligible. Unavailable is not zero.'}
        </p>
      )}
      {r.shape === 'series' && !none && nullCount > 0 && <p className="m-0 text-[13px] text-ink2">Gaps in the line are buckets with no eligible orders. Unavailable is not zero.</p>}
      {r.truncated && <p className="m-0 text-[13px] text-ink2">Showing {r.returned_rows} of {r.available_rows} eligible categories. The limit cut the rest.</p>}
      {r.shape === 'rank' && hasTie(r.table.rows, 2) && <p className="m-0 text-[13px] text-ink2">Rows with equal values are listed in code order. That order does not rank them.</p>}
    </div>
  )
}

const stroke = (api: CopilotApi | undefined) => (api?.origin === 'live' ? 'api' : 'mock')

function Answered({ a, api }: { a: CopilotAnswered; api: CopilotApi }) {
  return (
    <>
      <p className="m-0 mt-3 max-w-[60ch] text-[19px] font-medium leading-snug tracking-[-0.015em]">{a.answer}</p>
      {a.citation && <p className="m-0 mt-1 text-xs text-ink3">Cites row {a.citation.row + 1}, column {a.citation.column}.</p>}
      <p className="num m-0 mt-2 text-xs text-ink3 [overflow-wrap:anywhere]">{a.result.evidence.view} · {a.dataset.dataset_version} · {a.range.start_date} to {a.range.end_date}, end excluded</p>
      <Result a={a} />
      <p className="m-0 mt-4 max-w-[72ch] text-[13px] leading-relaxed text-ink3">Historical purchase cohorts. Recent orders may still lack delivery or review follow-up.</p>
      <p className="m-0 mt-3 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-ink3">
        <span aria-hidden className="prov" data-kind={stroke(api)} />
        <span>{provider(a.provider)}{api.origin === 'fixture' && `. Recorded fixture${originOf(a) ? `: ${originOf(a)}` : ''}. Not a live answer.`}</span>
      </p>
    </>
  )
}

function Clarify({ c, onUse }: { c: CopilotClarification; onUse: (q: string) => void }) {
  return (
    <>
      <p className="m-0 mt-3 max-w-[60ch] text-[19px] font-medium leading-snug tracking-[-0.015em]">{c.message}</p>
      <p className="m-0 mt-1 text-[13px] text-ink3">The question did not say {CLARIFY_REASON[c.reason] ?? 'enough'}. No data was read.</p>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <span className="text-xs text-ink3">Put it in your words:</span>
        {c.suggestions.map((s) => <button key={s} type="button" onClick={() => onUse(s)} className={btn}>{s}</button>)}
      </div>
    </>
  )
}

function Rejected({ r }: { r: CopilotRejected }) {
  return (
    <>
      <p className="m-0 mt-3 max-w-[60ch] text-[19px] font-medium leading-snug tracking-[-0.015em]">{r.message}</p>
      <p className="m-0 mt-1 text-[13px] text-ink3">{r.reason === 'UNSAFE' ? 'The Copilot refused this request.' : 'This is outside what the catalog can answer.'} No data was read. See “What it can answer”.</p>
    </>
  )
}

const tone: Record<string, 'neutral' | 'accent' | 'caution'> = { Answered: 'accent', 'Needs clarification': 'caution', 'Not supported': 'neutral', Refused: 'neutral' }

/**
 * One question and what came of it. The question is the heading, not a bubble: the card is a worksheet, and the accent
 * bearing marks the answer the evidence panel is explaining.
 */
export function CopilotEntry({ entry, api, inspected, stale, onEvidence, onUse, onRetry, onCancel, onReload }: {
  entry: Entry; api: CopilotApi; inspected: boolean; stale?: string
  onEvidence: () => void; onUse: (q: string) => void; onRetry: () => void; onCancel: () => void; onReload: () => void
}) {
  const o = entry.outcome
  const resp = o.kind === 'turn' ? o.response : undefined
  const word = resp ? outcomeWord(resp) : undefined
  return (
    <article aria-labelledby={`q-${entry.id}`} aria-busy={o.kind === 'pending' || undefined} className="@container relative rounded-[14px] border border-line bg-panel p-4 shadow-[var(--shadow)] md:px-6 md:py-5">
      {inspected && <span aria-hidden className="absolute inset-y-4 left-0 w-[3px] rounded-r-full bg-accent" />}
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <p className="m-0 text-xs font-medium text-ink3">You asked</p>
          <h3 id={`q-${entry.id}`} className="m-0 mt-0.5 text-[17px] font-medium tracking-[-0.02em] [overflow-wrap:anywhere]">{entry.question}</h3>
        </div>
        <span className="flex flex-wrap items-center gap-2">
          {api.origin === 'fixture' && <Chip dashed>Fixture replay</Chip>}
          {word && <Chip tone={tone[word]}>{word}</Chip>}
        </span>
      </div>
      {stale && <p role="status" className="m-0 mt-3 rounded-lg bg-cautionsoft px-3 py-2 text-[13px] text-caution">{stale}</p>}

      {o.kind === 'pending' && (
        <div role="status" className="mt-4">
          <p className="m-0 text-[13px] text-ink2">{api.origin === 'fixture' ? 'Looking up the recorded response…' : 'Running the deterministic plan…'}</p>
          <Skeleton className="mt-3 h-6 w-3/4" /><Skeleton className="mt-3 h-24 w-full" />
          <button type="button" onClick={onCancel} className={`${btn} mt-4`}>Cancel</button>
        </div>
      )}
      {o.kind === 'miss' && (
        <>
          <p className="m-0 mt-3 text-[15px] leading-relaxed text-ink2">No recorded response exists for this question. A fixture replay only knows its recorded examples, so nothing was answered and nothing was sent.</p>
          <p className="m-0 mt-1 text-[13px] text-ink3">Choose one of the recorded examples above.</p>
        </>
      )}
      {o.kind === 'cancelled' && (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <p className="m-0 text-[15px] text-ink2">Cancelled. No answer was recorded.</p>
          <button type="button" onClick={onRetry} className={btn}>Ask again</button>
        </div>
      )}
      {o.kind === 'error' && (() => {
        const d = describeError(o.error)
        return (
          <div>
            <StateMessage compact kind={d.kind} title={d.title} message={d.message} requestId={o.error.requestId} onRetry={d.retry ? onRetry : undefined} />
            {d.reload && <div className="flex justify-center"><button type="button" onClick={onReload} className={btn}>Reload dataset</button></div>}
          </div>
        )
      })()}
      {resp?.status === 'answered' && <Answered a={resp} api={api} />}
      {resp?.status === 'clarification_required' && <Clarify c={resp} onUse={onUse} />}
      {resp?.status === 'rejected' && <Rejected r={resp} />}

      {resp?.status === 'answered' && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
          <span className="num text-xs text-ink3">{resp.timings_ms.total} ms · request {resp.request_id}</span>
          <button type="button" onClick={onEvidence} aria-label={`Evidence for “${entry.question}”`} className={btn}>Evidence and SQL</button>
        </div>
      )}
    </article>
  )
}
