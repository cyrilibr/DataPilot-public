import { useEffect, useRef, type MouseEvent } from 'react'
import { LAYERS, OBJECT_TYPES, type CatalogSummary } from '../api/catalog-types'
import type { ApiError } from '../api/errors'
import { CATALOG_FIXTURE } from '../mock/catalog'
import { useMedia } from '../state/evidence'
import { catalogHash, SEARCH_MAX, useCatalog, type Catalog as CatalogState } from '../state/useCatalog'
import type { CatalogApi } from '../api/catalog-types'
import { layerType, ObjectDetail } from './CatalogDetail'
import { Chip, Panel, Skeleton, StateMessage, errorState } from './ui'

const field = 'surface h-9 rounded-[10px] px-3 text-[13px] text-ink'
const label = 'text-[12px] font-medium text-ink3'
const NARROW = '(min-width: 80rem)'

const failure = (e: ApiError, retry: () => void, title?: string, level?: 1 | 2 | 3) => {
  const s = e.code === 'VALIDATION_ERROR' ? { kind: 'error' as const, message: e.message } : errorState(e)
  return <StateMessage {...s} title={title} requestId={e.requestId} onRetry={retry} compact level={level} />
}

/** A click that navigates this tab. A modified or non-primary click opens elsewhere (or is handled by something else), so it is no reason to move focus here. */
const plain = (e: MouseEvent) => e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && !e.defaultPrevented

function Summary({ s, fixture }: { s: CatalogSummary; fixture: boolean }) {
  const c = s.counts, p = s.publication
  // The dataset facts are optional: name what is there, never the word "undefined".
  const credit = [s.dataset.license, s.dataset.attribution].filter(Boolean).join(', ')
  const facts = [s.dataset.name, credit].filter(Boolean)
  const source = facts.length ? `${facts.join('. ')}.` : undefined
  return (
    <>
      <Panel title="Catalog" description={source}>
        <dl className="m-0 grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
          {[['Objects', c.objects], ['Lineage edges', c.edges], ['Unresolved', c.unresolved]].map(([k, v]) => (
            <div key={k}><dt className="text-[12px] text-ink3">{k}</dt><dd className="num m-0 text-[22px] font-medium tracking-[-0.02em] text-ink">{v}</dd></div>
          ))}
          <div><dt className="text-[12px] text-ink3">By layer</dt><dd className="m-0 text-[13px] text-ink2">{Object.entries(c.by_layer).map(([k, v]) => `${k} ${v}`).join(' · ')}</dd></div>
        </dl>
        <dl className="m-0 mt-4 grid gap-x-6 gap-y-1 text-[12.5px] sm:grid-cols-[auto_minmax(0,1fr)]">
          <dt className="text-ink3">Catalog version</dt><dd className="m-0 break-all font-mono text-ink2">{s.catalog_version}</dd>
          <dt className="text-ink3">Source revision</dt><dd className="m-0 break-all font-mono text-ink2">{s.source_revision}</dd>
        </dl>
        {s.unavailable.length > 0 && (
          <details className="mt-3 text-[13px] text-ink2">
            <summary className="cursor-pointer">Not available in this catalog ({s.unavailable.length})</summary>
            <ul className="m-0 mt-1 list-disc pl-5">{s.unavailable.map((u) => <li key={u.facet}><span className="font-mono text-[12.5px]">{u.facet}</span>: {u.reason}</li>)}</ul>
          </details>
        )}
      </Panel>
      <Panel
        title="Publication evidence"
        description="What the API saw of the published warehouse when it answered. Observed and verified describe what was read or hashed, never that a transformation ran."
        actions={fixture ? <Chip tone="accent">Fixture only, no warehouse was observed</Chip> : <Chip tone={p.state === 'observed' ? 'neutral' : 'caution'}>{p.state === 'observed' ? 'Observed by the API' : 'Not observed'}</Chip>}
      >
        {p.dataset ? (
          <dl className="m-0 grid gap-x-6 gap-y-1 text-[13px] sm:grid-cols-[auto_minmax(0,1fr)]">
            <dt className="text-ink3">Dataset version</dt><dd className="m-0 break-all font-mono text-[12.5px] text-ink">{p.dataset.dataset_version}</dd>
            <dt className="text-ink3">Source</dt><dd className="m-0 text-ink">{p.dataset.source}</dd>
            <dt className="text-ink3">Published</dt><dd className="m-0 text-ink">{p.dataset.published_at}, covering {p.dataset.coverage_start} to {p.dataset.coverage_end}</dd>
            <dt className="text-ink3">Identity</dt><dd className="m-0 text-ink">{p.identity.status}</dd>
            <dt className="text-ink3">Definitions</dt><dd className="m-0 text-ink">{p.definitions} to the published revision</dd>
          </dl>
        ) : <p className="m-0 text-[13px] text-ink2">Not observed{p.reason ? `: ${p.reason.replaceAll('_', ' ')}` : ''}. Nothing below is a statement about a published dataset.</p>}
        <details className="mt-3 text-[13px] text-ink2">
          <summary className="cursor-pointer">Claims and evidence tiers ({p.claims.length})</summary>
          <ul className="m-0 mt-2 grid list-none gap-2 p-0">
            {p.claims.map((c) => <li key={c.claim}><span className="font-mono text-[12.5px] text-ink">{c.claim}</span> <span className="font-medium text-ink">{c.status.replaceAll('_', ' ')}</span><span className="block text-ink3">{c.basis}</span></li>)}
          </ul>
          <dl className="m-0 mt-3 grid gap-x-6 gap-y-1 sm:grid-cols-[auto_minmax(0,1fr)]">
            {Object.entries(s.evidence_tiers).map(([k, v]) => <div key={k} className="contents"><dt className="font-mono text-[12.5px] text-ink">{k}</dt><dd className="m-0 text-ink3">{v}</dd></div>)}
          </dl>
        </details>
        {fixture && (
          <details className="mt-3 text-[13px] text-ink2">
            <summary className="cursor-pointer">About this fixture</summary>
            <dl className="m-0 mt-2 grid gap-x-6 gap-y-1 text-[12.5px] sm:grid-cols-[auto_minmax(0,1fr)]">
              <dt className="text-ink3">Source commit</dt><dd className="m-0 break-all font-mono">{CATALOG_FIXTURE.source_commit}</dd>
              <dt className="text-ink3">Generated with</dt><dd className="m-0">{CATALOG_FIXTURE.generated_with}</dd>
              <dt className="text-ink3">Content</dt><dd className="m-0">{CATALOG_FIXTURE.objects} objects, {CATALOG_FIXTURE.edges} edges. The catalog is the real generated artifact; the publication evidence above is a stand-in.</dd>
              <dt className="text-ink3">dbt manifest cross-check</dt><dd className="m-0">{CATALOG_FIXTURE.manifest_cross_check}</dd>
            </dl>
          </details>
        )}
      </Panel>
    </>
  )
}

function Objects({ c, onPick }: { c: CatalogState; onPick: (id: string, e: MouseEvent) => void }) {
  const { scope, objects, results } = c
  const loaded = objects.data?.items.length ?? 0, total = objects.data?.total ?? 0
  const filters = [scope.layer && `layer ${scope.layer}`, scope.type && `type ${scope.type.replace('_', ' ')}`].filter(Boolean).join(', ')
  return (
    <Panel title="Objects" description="Search and filter the catalog.">
      <div className="grid gap-3">
        <div className="grid gap-1">
          <label htmlFor="catalog-q" className={label}>Search</label>
          <input id="catalog-q" type="search" value={scope.q} maxLength={SEARCH_MAX} onChange={(e) => c.patch({ q: e.target.value })} aria-describedby="catalog-scope" placeholder="Name, id or description" className={field} autoComplete="off" />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div className="grid gap-1">
            <label htmlFor="catalog-layer" className={label}>Layer</label>
            <select id="catalog-layer" value={scope.layer ?? ''} onChange={(e) => c.patch({ layer: LAYERS.find((l) => l === e.target.value) })} className={field}>
              <option value="">All layers</option>{LAYERS.map((l) => <option key={l} value={l}>{l}</option>)}
            </select>
          </div>
          <div className="grid gap-1">
            <label htmlFor="catalog-type" className={label}>Type</label>
            <select id="catalog-type" value={scope.type ?? ''} onChange={(e) => c.patch({ type: OBJECT_TYPES.find((t) => t === e.target.value) })} className={field}>
              <option value="">All types</option>{OBJECT_TYPES.map((t) => <option key={t} value={t}>{t.replace('_', ' ')}</option>)}
            </select>
          </div>
        </div>
        <p id="catalog-scope" aria-live="polite" className="m-0 text-[12.5px] leading-relaxed text-ink3">
          {objects.data
            ? <>Search covers the {loaded} loaded object{loaded === 1 ? '' : 's'}{filters ? ` (${filters})` : ''}, by id, name and description. It does not search columns or lineage.
              {total > loaded && ` The catalog has ${total} matching objects; only the first ${loaded} are loaded, so search cannot reach the rest.`}
              {results && scope.q.trim() ? ` ${results.length} match${results.length === 1 ? '' : 'es'}.` : ''}</>
            : 'Search runs over the objects once they are loaded.'}
        </p>
      </div>
      <div className="mt-4">
        {objects.loading && <div role="status" aria-busy="true" aria-label="Loading objects" className="grid gap-2">{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} className="h-11 w-full" />)}</div>}
        {objects.error && failure(objects.error, objects.reload, 'Objects could not be loaded')}
        {results && results.length === 0 && (
          <StateMessage compact kind="empty" title={loaded > 0 ? 'No loaded object matches' : filters ? 'No objects match these filters' : 'The catalog has no objects'} message={loaded > 0 ? 'Try other words, or clear the filters.' : filters ? `Nothing in the catalog has ${filters}. Change or clear the filters.` : 'This catalog version lists no objects.'} />
        )}
        {results && results.length > 0 && (
          <ul aria-label="Catalog objects" className="m-0 grid max-h-[26rem] list-none gap-1 overflow-y-auto p-0">
            {results.map((o) => {
              const here = o.id === scope.object
              return (
                <li key={o.id}>
                  <a href={catalogHash({ ...scope, object: o.id })} aria-current={here ? 'true' : undefined} onClick={(e) => onPick(o.id, e)}
                    className={`block rounded-[9px] px-3 py-2 transition-colors ${here ? 'surface font-medium text-ink' : 'text-ink2 hover:bg-hover hover:text-ink'}`}>
                    <span className="block text-[13.5px]">{o.name}</span>
                    <span className="block break-all font-mono text-[11.5px] text-ink3">{o.id}</span>
                    <span className="block text-[11.5px] text-ink3">{layerType(o)}</span>
                  </a>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </Panel>
  )
}

function Workspace({ api, mode }: { api: CatalogApi; mode: 'mock' | 'real' }) {
  const state = useCatalog(api)
  const wide = useMedia(NARROW)
  const focusTarget = useRef<string | null>(null), heading = useRef<HTMLHeadingElement>(null)
  const fixture = mode === 'mock'
  const { scope, summary, detail, lineage } = state
  const shown = detail.data?.object.id
  // Following a neighbour, or choosing an object where the detail sits below the list, moves focus to the detail it opened. The intent
  // names the object it is for and ends when that object shows, when the selection moves elsewhere, or when its request fails.
  useEffect(() => {
    const want = focusTarget.current
    if (want === null) return
    if (shown === want) { focusTarget.current = null; heading.current?.focus({ preventScroll: true }); heading.current?.scrollIntoView?.({ block: 'start' }) }
    else if (scope.object !== want || detail.error) focusTarget.current = null
  }, [shown, scope.object, detail.error])
  const intend = (id: string, e: MouseEvent, move: boolean) => { if (move && plain(e) && id !== shown) focusTarget.current = id }
  const onPick = (id: string, e: MouseEvent) => intend(id, e, !wide)

  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <h1 className="m-0 text-[26px] font-medium leading-[1.15] tracking-[-0.035em] md:text-[30px]">Data Catalog</h1>
          <p className="m-0 mt-1 max-w-[80ch] text-[13px] text-ink2">What each object in the warehouse is, what feeds it and what reads it. Metadata read from the repository, not a record of what ran.</p>
        </div>
        {fixture && <div className="max-w-full [&>span]:whitespace-normal"><Chip tone="accent">Fixture data: generated catalog, no warehouse observed</Chip></div>}
      </div>

      {state.versionSkew && (
        <p role="alert" className="m-0 mt-4 rounded-[10px] border border-caution p-3 text-[13px] text-ink">
          <strong className="font-medium text-caution">The catalog changed while this page was open.</strong> Responses come from different catalog versions, so they are not combined.{' '}
          <button type="button" onClick={state.reloadAll} className="font-medium text-accent underline">Reload</button>
        </p>
      )}

      <div className="mt-5 grid items-start gap-4 xl:grid-cols-[22rem_minmax(0,1fr)]">
        <Objects c={state} onPick={onPick} />
        <div className="min-w-0">
          {!scope.object ? (
            <section aria-label="Object details" className="surface rounded-[14px] p-5">
              <StateMessage compact level={2} kind="empty" title="Select an object" message="Its details and its immediate upstream and downstream neighbours appear here." />
            </section>
          ) : detail.loading ? (
            <div role="status" aria-busy="true" aria-label="Loading object" className="surface rounded-[14px] p-5"><Skeleton className="h-6 w-64" /><Skeleton className="mt-3 h-4 w-96 max-w-full" /><Skeleton className="mt-6 h-40 w-full" /></div>
          ) : detail.error?.code === 'NOT_FOUND' ? (
            <section aria-label="Object details" className="surface rounded-[14px] p-5">
              <StateMessage compact level={2} kind="empty" title="No such object" message={`${scope.object} is not in this catalog version. A link may be out of date.`} requestId={detail.error.requestId} />
              <div className="text-center"><button type="button" onClick={() => state.select(undefined)} className="rounded-[10px] px-3 py-1.5 text-[13px] font-medium text-accent hover:bg-hover">Clear selection</button></div>
            </section>
          ) : detail.error ? (
            <section aria-label="Object details" className="surface rounded-[14px] p-5">{failure(detail.error, detail.reload, 'The object could not be loaded', 2)}</section>
          ) : detail.data ? (
            <ObjectDetail d={detail.data} summary={summary.data} fixture={fixture} scope={scope} headingRef={heading} onFollow={(id, e) => intend(id, e, true)}
              lineage={{ data: lineage.data, loading: lineage.loading, error: lineage.error, reload: lineage.reload, consistency: state.consistency }} />
          ) : null}
        </div>
      </div>
      <div className="mt-4 grid gap-4">
        {summary.loading && <div role="status" aria-busy="true" aria-label="Loading catalog summary"><Skeleton className="h-28 w-full" /></div>}
        {summary.error && <section aria-label="Catalog" className="surface rounded-[14px] p-5">{failure(summary.error, summary.reload, 'The catalog summary could not be loaded', 2)}</section>}
        {summary.data && <Summary s={summary.data} fixture={fixture} />}
      </div>

    </>
  )
}

/** The Data Catalog: search and filter objects, open one, follow its immediate lineage. `api` is absent where no Catalog client is wired. */
export function Catalog({ api, mode }: { api?: CatalogApi; mode: 'mock' | 'real' }) {
  if (!api) return <StateMessage kind="unavailable" level={1} title="The Catalog is not connected" message="No Catalog client is configured, so nothing is requested." />
  return <Workspace api={api} mode={mode} />
}
