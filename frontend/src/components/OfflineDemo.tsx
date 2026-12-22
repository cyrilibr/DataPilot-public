import { useId, useRef } from 'react'
import { appHref } from '../lib/links'
import { Icons } from './ui'

const REPO = 'https://github.com/cyrilibr/DataPilot-public'
const link = 'font-medium text-accent underline-offset-4 hover:underline'

const PARTS = [
  ['Synthetic data', 'Every figure comes from deterministic fixtures. None is a real sale or an Olist result.'],
  ['Recorded Copilot responses', 'Scripted questions replay recorded and illustrative responses. No language model runs.'],
  ['Precomputed forecasts', 'The backtests are fixed synthetic results. No model is trained or run in this file.'],
  ['Simulated operations', 'Pipeline runs, quality results and service states are fixtures. No live system is observed.'],
  ['The full system', 'The PostgreSQL warehouse, dbt models, API and forecasting benchmark are in the repository and run locally with Docker.'],
] as const

const STATES = [
  ['Loading', 'slow', 'overview'],
  ['Empty', 'empty', 'overview'],
  ['Degraded', 'degraded', 'monitoring'],
  ['Pipeline run in progress', 'active_run_held', 'engineering'],
  ['Error', 'error', 'catalog'],
] as const

/** Offline demo only: what the single file contains, what it only simulates, and where the full system lives. */
export function OfflineDemo({ className }: { className: string }) {
  const ref = useRef<HTMLDialogElement>(null)
  const id = useId()
  return (
    <>
      <button type="button" onClick={() => ref.current?.showModal()} className={className}>About this demo</button>
      {/* The scenario stays in the address while the sidebar changes workspaces. */}
      {new URLSearchParams(window.location.search).has('scenario') && <a href={appHref('overview')} className={className}>Leave the simulated state</a>}
      <dialog
        ref={ref}
        aria-labelledby={id}
        // The drawer and the command menu listen on window; keys pressed here belong to this dialog.
        onKeyDown={(e) => e.stopPropagation()}
        onClick={(e) => { if (e.target === e.currentTarget) ref.current?.close() }}
        style={{ margin: 'auto' }}
        className="w-[min(640px,calc(100vw-24px))] max-w-none rounded-[16px] border border-line bg-panel p-0 text-left text-ink shadow-[var(--shadow-float)]"
      >
        <div className="p-5 text-[13.5px] leading-relaxed text-ink2">
          <div className="flex items-center gap-3">
            <h2 id={id} className="m-0 text-[19px] font-medium tracking-[-0.025em] text-ink">About this demo</h2>
            <button type="button" onClick={() => ref.current?.close()} aria-label="Close" className="ml-auto grid size-8 place-items-center rounded-lg text-ink3 transition hover:bg-hover hover:text-ink">{Icons.close}</button>
          </div>
          <p className="m-0 mt-3">This is the DataPilot V1 frontend in one file. It has no backend and sends nothing.</p>
          <dl className="m-0 mt-4 grid gap-3">
            {PARTS.map(([term, text]) => <div key={term}><dt className="font-medium text-ink">{term}</dt><dd className="m-0">{text}</dd></div>)}
          </dl>
          <p className="m-0 mt-4 flex flex-wrap gap-x-4 gap-y-2 border-t border-line pt-4">
            <span>Preview a simulated state:</span>
            {STATES.map(([label, scenario, route]) => <a key={label} href={appHref(route).replace('#', `&scenario=${scenario}#`)} className={link}>{label}</a>)}
            <a href={appHref('overview')} className={link}>Back to normal</a>
          </p>
          <p className="m-0 mt-4 flex flex-wrap gap-x-4 gap-y-2 border-t border-line pt-4">
            <a href={REPO} target="_blank" rel="noopener noreferrer" className={link}>Source on GitHub</a>
            <a href={`${REPO}/blob/main/docs/INSTALL.md`} target="_blank" rel="noopener noreferrer" className={link}>Install the full system</a>
            <span className="text-ink3">These two links need a connection.</span>
          </p>
          <details className="mt-4 border-t border-line pt-4">
            <summary className="cursor-pointer font-medium text-ink">Licences and credits</summary>
            <pre tabIndex={0} className="m-0 mt-3 max-h-[min(420px,60vh)] overflow-y-auto whitespace-pre-wrap text-xs">{document.getElementById('licences')?.textContent}</pre>
          </details>
        </div>
      </dialog>
    </>
  )
}
