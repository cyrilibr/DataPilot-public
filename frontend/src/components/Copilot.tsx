import { useMemo, useRef, useState } from 'react'
import type { CopilotApi } from '../api/copilot-types'
import type { AnalyticsApi, Dataset } from '../api/types'
import { CATALOG, SUGGESTIONS, UNSUPPORTED } from '../lib/copilot'
import { copilotEvidence, copilotProvenance } from '../lib/copilotEvidence'
import { RECORDED } from '../mock/copilot'
import { useEvidence, useEvidenceSource } from '../state/evidence'
import { useResource, type Resource } from '../state/useResource'
import { useCopilot } from '../state/useCopilot'
import { PROVENANCE } from './EvidencePanel'
import { CopilotEntry } from './CopilotAnswer'
import { Chip, errorState, Icons, Skeleton, StateMessage } from './ui'

const MAX = 512

function Lanes({ api }: { api: CopilotApi | undefined }) {
  const cell = 'surface rounded-[14px] p-5'
  return (
    <section aria-label="Lanes" className="grid gap-2 @3xl:grid-cols-2">
      <div className={cell}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="m-0 flex items-center gap-2.5 text-[15px] font-medium"><span aria-hidden className="prov" data-kind={api ? 'mock' : 'docs'} />Deterministic answers</h2>
          <Chip dashed={!api} tone={api ? 'accent' : 'neutral'}>{!api ? 'Not enabled' : api.origin === 'fixture' ? 'Fixture replay' : 'Live'}</Chip>
        </div>
        <p className="m-0 mt-2 max-w-[60ch] text-[14px] leading-relaxed text-ink2">
          {!api
            ? 'The backend can answer a closed set of questions with no model: a question must match a fixed grammar, and one reviewed query computes the figure. Its activation is on hold pending a security review, so this page sends no Copilot request.'
            : 'Recorded responses are replayed in this browser to show how answers, evidence and refusals look. No question leaves the page and no SQL runs.'}
        </p>
        <p className="m-0 mt-2 text-xs text-ink3">Grammar en-1 · Catalog gold-1 · Policy guard-1 · No model</p>
      </div>
      <div className={cell}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="m-0 flex items-center gap-2.5 text-[15px] font-medium"><span aria-hidden className="prov" data-kind="proposed" />Assisted interpretation</h2>
          <Chip dashed>Not authorized</Chip>
        </div>
        <p className="m-0 mt-2 max-w-[60ch] text-[14px] leading-relaxed text-ink2">
          A local model could propose how to read an unfamiliar question, and you would confirm the reading before anything ran. No contract or approval exists for it, so it is not part of this page and nothing here can propose or confirm.
        </p>
        <p className="m-0 mt-2 text-xs text-ink3">No hosted inference · No confirmation step</p>
      </div>
    </section>
  )
}

function Scope({ dataset, mode, api }: { dataset: Resource<Dataset>; mode: 'mock' | 'real'; api: CopilotApi | undefined }) {
  const d = dataset.data
  if (dataset.error) return <StateMessage compact {...errorState(dataset.error)} title="Dataset facts are unavailable" requestId={dataset.error.requestId} onRetry={dataset.reload} />
  if (!d) return <div role="status" aria-label="Loading scope" className="py-1"><Skeleton className="h-4 w-full max-w-[640px]" /></div>
  const f = 'flex items-baseline gap-1.5'
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 text-[13px]">
        <span className="flex items-center gap-2 text-ink3"><span aria-hidden className="prov" data-kind={mode === 'mock' ? 'mock' : 'api'} />{PROVENANCE[mode === 'mock' ? 'mock' : 'api']}</span>
        <span className={f}><span className="text-ink3">Dataset</span><span className="num font-medium [overflow-wrap:anywhere]">{d.dataset_version}</span></span>
        <span className={f}><span className="text-ink3">Source</span><span className="font-medium">{d.source === 'synthetic' ? 'Synthetic demo data' : 'Olist public dataset'}</span></span>
        <span className={f}><span className="text-ink3">Interval, end excluded</span><span className="num font-medium">{d.default_range.start_date} to {d.default_range.end_date}</span></span>
      </div>
      {api?.origin === 'fixture' && <p className="m-0 mt-2 text-[13px] text-ink3">Recorded responses carry their own dataset and interval, which can differ from the scope above.</p>}
    </>
  )
}

/**
 * The AI Copilot workspace. Without a `copilot` api (the default, and the only possibility in real mode today) it asks
 * nothing and answers nothing: the composer is usable for drafting, and the page says why it cannot send.
 */
export function Copilot({ api, copilot, mode }: { api: AnalyticsApi; copilot?: CopilotApi; mode: 'mock' | 'real' }) {
  const dataset = useResource((s) => api.getDataset(s), 'copilot-scope')
  const ds = dataset.data
  const c = useCopilot(copilot)
  const ev = useEvidence()
  const [text, setText] = useState('')
  const field = useRef<HTMLTextAreaElement>(null)
  const source = useMemo(() => copilotEvidence(copilot, ds, c.entries), [copilot, ds, c.entries])
  useEvidenceSource(source)

  const ready = !!copilot && !!ds && !c.busy
  const question = text.trim()
  const submit = () => {
    if (!ready || !question || !ds) return
    if (c.ask({ question, expected_dataset_version: ds.dataset_version, range: ds.default_range })) setText('')
  }
  const fill = (q: string) => { setText(q); field.current?.focus() }
  const why = !copilot ? 'Live Copilot is not enabled, so this question cannot be sent. Nothing typed here leaves this page.' : !ds ? 'Waiting for the dataset scope.' : c.busy ? 'A question is running. Cancel it to ask another.' : copilot.origin === 'fixture' ? 'Fixture replay. Only the recorded examples are answered. Nothing is sent.' : 'Enter asks. Shift+Enter adds a line.'
  const groups = copilot?.origin === 'fixture' ? [{ group: 'Recorded examples', questions: RECORDED.map((r) => r.question) }] : SUGGESTIONS

  return (
    <div className="@container">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="max-w-[62ch]">
          <h1 className="m-0 text-[30px] font-medium leading-tight tracking-[-0.035em] md:text-[36px]">AI Copilot</h1>
          <p className="m-0 mt-2 text-[15px] leading-relaxed text-ink2">Ask a bounded question about the catalogued metrics, and see the evidence and SQL behind each answer.</p>
        </div>
        <Chip dashed={!copilot} tone={copilot ? 'accent' : 'neutral'}>{!copilot ? 'Not enabled' : copilot.origin === 'fixture' ? 'Fixture replay' : 'Live'}</Chip>
      </div>

      <div className="mt-6"><Lanes api={copilot} /></div>
      <div className="mt-4 border-y border-line py-3"><Scope dataset={dataset} mode={mode} api={copilot} /></div>

      <div className="mt-6 grid items-start gap-6 @4xl:grid-cols-[minmax(0,1fr)_300px]">
        <div className="min-w-0">
          <form onSubmit={(e) => { e.preventDefault(); submit() }} aria-label="Ask a question">
            <div className="surface rounded-[14px] transition focus-within:border-accent/60 focus-within:ring-4 focus-within:ring-accent/10">
              <label htmlFor="copilot-question" className="block px-4 pt-3 text-xs font-medium text-ink3">Your question</label>
              <textarea
                id="copilot-question" ref={field} rows={2} maxLength={MAX} value={text} onChange={(e) => setText(e.target.value)}
                aria-describedby="copilot-why"
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && ready && question) { e.preventDefault(); submit() } }}
                placeholder="For example: Show GMV by day"
                className="block w-full resize-none bg-transparent px-4 py-2 text-[16px] leading-relaxed text-ink outline-none placeholder:text-ink3"
              />
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-line px-4 py-2.5">
                <p id="copilot-why" className="m-0 flex min-w-0 flex-1 basis-60 items-start gap-2 text-[13px] leading-snug text-ink2">
                  {!copilot && <span className="mt-px shrink-0 text-ink3">{Icons.cloud}</span>}{why}
                </p>
                <span className="num text-xs text-ink3" aria-label={`${text.length} of ${MAX} characters`}>{text.length}/{MAX}</span>
                <button
                  type="submit" aria-disabled={!ready || !question} aria-describedby="copilot-why" aria-keyshortcuts="Enter"
                  className="rounded-[10px] bg-accent px-5 py-2 text-[14px] shadow-[inset_0_1px_0_rgb(255_255_255/0.18)] font-medium text-accentink transition hover:brightness-110 active:scale-[0.97] aria-disabled:cursor-not-allowed aria-disabled:bg-sunken aria-disabled:text-ink3 aria-disabled:hover:brightness-100 aria-disabled:active:scale-100"
                >Ask</button>
              </div>
            </div>
          </form>

          <section aria-label="Suggested questions" className="mt-4 grid gap-3">
            {groups.map((g) => (
              <div key={g.group} className="flex flex-wrap items-center gap-2">
                <span className="w-28 shrink-0 text-xs font-medium text-ink3">{g.group}</span>
                {g.questions.map((q) => (
                  <button key={q} type="button" onClick={() => fill(q)} className="surface rounded-[10px] px-3 py-1.5 text-[13px] text-ink transition hover:-translate-y-px hover:border-edge hover:text-accent active:scale-[0.97]">{q}</button>
                ))}
              </div>
            ))}
            <p className="m-0 text-xs text-ink3">{copilot?.origin === 'fixture' ? 'Choosing a question fills the box. You still press Ask.' : 'Wording taken from questions the backend’s offline protocol expects to answer. Choosing one fills the box and sends nothing.'}</p>
          </section>

          <section aria-label="Questions this session" className="mt-8 grid gap-4">
            <h2 className="m-0 text-[17px] font-medium tracking-[-0.02em]">This session</h2>
            {c.entries.length === 0 && (
              <div className="flex min-h-48 flex-col items-center justify-center gap-2 rounded-[14px] border border-dashed border-edge px-6 py-10 text-center">
                <span className="text-ink3">{copilot ? Icons.empty : Icons.cloud}</span>
                <h3 className="m-0 text-[15px] font-medium">{copilot ? 'No question asked yet' : 'Live Copilot is not enabled'}</h3>
                <p className="m-0 max-w-[46ch] text-[13px] leading-relaxed text-ink3">
                  {copilot ? 'Questions and their answers appear here, newest first. They stay in this tab and are not stored.' : 'No question has been asked and no answer is shown. A question you write here is not sent anywhere.'}
                </p>
              </div>
            )}
            {copilot && c.entries.map((e) => {
              const o = e.outcome
              const id = o.kind === 'turn' && o.response.status === 'answered' ? `turn:${e.id}` : undefined
              const stale = ds && e.request.expected_dataset_version !== ds.dataset_version ? `Asked on dataset ${e.request.expected_dataset_version}. The published dataset is now ${ds.dataset_version}, so this answer is not for the current data.` : undefined
              return (
                <CopilotEntry
                  key={e.id} entry={e} api={copilot} stale={stale} inspected={!!id && ev.open && ev.selectedId === id}
                  onEvidence={() => id && ev.inspect(id, true)} onUse={fill} onRetry={() => c.retry(e.id)} onCancel={c.cancel} onReload={dataset.reload}
                />
              )
            })}
          </section>
        </div>

        <aside aria-label="What it can answer" className="surface min-w-0 rounded-[14px] p-5 @4xl:sticky @4xl:top-[73px]">
          <h2 className="m-0 text-[17px] font-medium tracking-[-0.02em]">What it can answer</h2>
          <ul className="m-0 mt-3 grid list-none gap-3 p-0 text-[13px] leading-relaxed text-ink2">
            <li><strong className="font-medium text-ink">One figure</strong> over the selected interval.</li>
            <li><strong className="font-medium text-ink">A series</strong> by day, week or month, up to 100 buckets.</li>
            <li><strong className="font-medium text-ink">A category ranking</strong> by GMV or items sold, 1 to 100 rows.</li>
          </ul>
          <details className="group mt-4 border-t border-line pt-3">
            <summary className="flex cursor-pointer list-none items-center gap-1.5 text-[13px] font-medium [&::-webkit-details-marker]:hidden">
              <span className="text-ink3 transition-transform group-open:rotate-90">{Icons.arrow}</span>Metrics and definitions
            </summary>
            <dl className="m-0 mt-3 grid gap-3">
              {Object.values(CATALOG).map((m) => <div key={m.name}><dt className="text-[13px] font-medium">{m.name}</dt><dd className="m-0 mt-0.5 text-xs leading-relaxed text-ink3">{m.definition}</dd></div>)}
            </dl>
          </details>
          <div className="mt-4 border-t border-line pt-3">
            <h3 className="m-0 text-[13px] font-medium">It will not answer</h3>
            <p className="m-0 mt-1.5 text-[13px] leading-relaxed text-ink2">{UNSUPPORTED.join(', ')}.</p>
          </div>
          <p className="m-0 mt-4 flex items-center gap-2.5 border-t border-line pt-3 text-xs text-ink3"><span aria-hidden className="prov" data-kind="docs" />{PROVENANCE[copilotProvenance(undefined)]}, catalog gold-1.</p>
        </aside>
      </div>
    </div>
  )
}
