import { useReducedMotion } from 'motion/react'
import * as motion from 'motion/react-m'
import { useEffect, useRef } from 'react'
import { current, useEvidence, type Provenance } from '../state/evidence'
import { Icons, restoreFocus } from './ui'

export const PROVENANCE: Record<Provenance, string> = {
  api: 'Served by the DataPilot API',
  mock: 'Synthetic data from the built-in mock API',
  docs: 'From project documentation',
  browser: 'Observed by this browser',
  proposed: 'Proposed by a model, not yet confirmed',
}

/**
 * The contextual evidence panel. Pinned beside the canvas on wide screens (complementary, never traps focus);
 * a modal sheet below 1400 px that takes focus and returns it on close.
 */
export function EvidencePanel() {
  const { source, selectedId, open, setOpen, wide } = useEvidence()
  const item = current(source, selectedId)
  const heading = useRef<HTMLHeadingElement>(null)
  const returnTo = useRef<HTMLElement | null>(null)
  const modal = open && !wide && !!item
  const still = useReducedMotion() // the panel and its content appear without sliding when motion is reduced

  useEffect(() => {
    if (!modal) return
    returnTo.current = document.activeElement === document.body ? null : (document.activeElement as HTMLElement | null)
    heading.current?.focus()
    // A layer above (the command menu) claims its Escape with preventDefault; only the topmost layer closes.
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.defaultPrevented) setOpen(false) }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey); restoreFocus(returnTo.current) }
  }, [modal, setOpen])

  if (!open || !item) return null
  return (
    <>
      {modal && <div aria-hidden className="fixed inset-0 z-40 bg-scrim" onClick={() => setOpen(false)} />}
      <motion.aside
        id="evidence"
        role={modal ? 'dialog' : 'complementary'}
        aria-modal={modal || undefined}
        aria-labelledby="evidence-title"
        initial={still ? false : { opacity: 0, x: 16 }}
        animate={{ opacity: 1, x: 0 }}
        transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }}
        className={modal
          ? 'fixed inset-y-0 right-0 z-50 flex w-[min(420px,100vw)] flex-col overflow-y-auto border-l border-line bg-panel shadow-[var(--shadow-float)]'
          : 'sticky top-[57px] flex h-[calc(100dvh-73px)] w-[372px] shrink-0 flex-col overflow-y-auto border-l border-line bg-panel2'}
      >
        <div className="flex items-center justify-between gap-3 px-6 pb-1 pt-5">
          <p id="evidence-title" className="m-0 text-[13px] font-medium text-ink">Evidence</p>
          <button onClick={() => setOpen(false)} aria-label="Close evidence panel" className="grid size-8 place-items-center rounded-lg text-ink3 transition hover:bg-hover hover:text-ink">{Icons.close}</button>
        </div>
        <p className="sr-only" aria-live="polite">{`Evidence for ${item.title}`}</p>
        <motion.div key={item.id} initial={still ? false : { opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.2 }} className="flex flex-1 flex-col px-6 pb-6">
          <div className="relative mt-3 pl-4">
            {/* The bearing: the same accent rule marks the inspected object on the canvas. */}
            <span aria-hidden className="absolute inset-y-0.5 left-0 w-[3px] rounded-full bg-accent" />
            <p className="m-0 text-xs font-medium text-ink3">{item.kind}</p>
            <h2 ref={heading} tabIndex={-1} className="m-0 mt-0.5 text-[19px] font-medium leading-snug tracking-[-0.025em] outline-none">{item.title}</h2>
            {item.value && <p className="num display m-0 mt-2 text-[34px] text-ink [overflow-wrap:anywhere]">{item.value}</p>}
          </div>
          <p className="m-0 mt-4 text-[14px] leading-relaxed text-ink2">{item.summary}</p>

          {item.why && (
            <section aria-label="Definition" className="mt-6 border-t border-line pt-5">
              <h3 className="m-0 text-[13px] font-medium">Definition</h3>
              <p className="m-0 mt-1.5 text-[13px] leading-relaxed text-ink2">{item.why}</p>
            </section>
          )}

          <details className="group mt-5 border-t border-line pt-4" open>
            <summary className="flex cursor-pointer list-none items-center gap-1.5 text-[13px] font-medium [&::-webkit-details-marker]:hidden">
              <span className="text-ink3 transition-transform group-open:rotate-90">{Icons.arrow}</span>Show evidence
            </summary>
            <dl className="surface m-0 mt-3 grid divide-y divide-line overflow-hidden rounded-[12px]">
              {item.facts.map((f) => (
                <div key={f.label} className="flex items-baseline justify-between gap-4 px-3.5 py-2.5">
                  <dt className="min-w-0 text-[13px] text-ink3">{f.label}</dt>
                  {/* Short figures never break; long identifiers and intervals wrap inside their column. */}
                  <dd className={`num m-0 max-w-[62%] shrink-0 text-right text-[13px] font-medium ${f.value.length > 24 ? '[overflow-wrap:anywhere]' : 'whitespace-nowrap'}`}>{f.value}</dd>
                </div>
              ))}
            </dl>
          </details>

          {item.raw && (
            <details className="group mt-4 border-t border-line pt-4">
              <summary className="flex cursor-pointer list-none items-center gap-1.5 text-[13px] font-medium [&::-webkit-details-marker]:hidden">
                <span className="text-ink3 transition-transform group-open:rotate-90">{Icons.arrow}</span>Show raw requests
              </summary>
              {item.provenance === 'mock' && <p className="m-0 mt-3 text-xs leading-relaxed text-ink3">The equivalent API requests. In mock mode the browser answers them itself, so none of these were sent.</p>}
              <pre className="m-0 mt-3 overflow-x-auto whitespace-pre-wrap rounded-[12px] bg-sunken p-3.5 font-mono text-[12px] leading-relaxed text-ink2 [overflow-wrap:anywhere]">{item.raw.join('\n')}</pre>
            </details>
          )}

          <p className="m-0 mt-auto flex items-center gap-2.5 pt-6 text-xs text-ink3">
            <span aria-hidden className="prov" data-kind={item.provenance} />{PROVENANCE[item.provenance]}
          </p>
        </motion.div>
      </motion.aside>
    </>
  )
}
