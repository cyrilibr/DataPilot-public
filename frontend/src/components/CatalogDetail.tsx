import type { MouseEvent, RefObject } from 'react'
import type { CatalogEdge, CatalogLineage, CatalogObject, CatalogObjectDetail, CatalogSummary } from '../api/catalog-types'
import type { ApiError } from '../api/errors'
import { catalogHash, publicationAgreement, type CatalogScope, type Consistency } from '../state/useCatalog'
import { Chip, Panel, Skeleton, StateMessage } from './ui'

const mono = 'font-mono text-[12.5px] break-all'
const th = 'px-3 py-2 text-left text-[12px] font-medium text-ink3'
const td = 'px-3 py-2 align-top text-[13px] text-ink2'

export const layerType = (o: { layer: string; type: string }) => `${o.layer} · ${o.type.replace('_', ' ')}`

function Facts({ rows }: { rows: [string, React.ReactNode][] }) {
  return (
    <dl className="m-0 grid gap-x-6 gap-y-3 sm:grid-cols-[minmax(0,13rem)_minmax(0,1fr)]">
      {rows.map(([k, v]) => (<div key={k} className="contents"><dt className="text-[13px] text-ink3">{k}</dt><dd className="m-0 min-w-0 text-[13px] text-ink">{v}</dd></div>))}
    </dl>
  )
}

type Follow = (id: string, e: MouseEvent) => void

/** One neighbour of the focus. `edge` is absent when only the object detail is known (lineage unavailable). */
interface Neighbour { id: string; name?: string; layer?: string; type?: string; edge?: CatalogEdge }

function NeighbourList({ label, items, empty, scope, onFollow }: { label: string; items: Neighbour[]; empty: string; scope: CatalogScope; onFollow: Follow }) {
  return (
    <section aria-label={label} className="min-w-0">
      <h3 className="m-0 mb-2 text-[13px] font-medium text-ink">{label} <span className="num font-normal text-ink3">({items.length})</span></h3>
      {items.length === 0 ? <p className="m-0 text-[13px] text-ink3">{empty}</p> : (
        <ul className="m-0 grid list-none gap-2 p-0">
          {items.map((n) => (
            <li key={n.id} className="rounded-[10px] border border-line px-3 py-2">
              <a href={catalogHash({ ...scope, object: n.id })} onClick={(e) => onFollow(n.id, e)} className="block text-[13.5px] font-medium text-ink hover:text-accent">
                {n.name ?? n.id}<span className={`${mono} block font-normal text-ink3`}>{n.id}</span>
              </a>
              {n.layer && n.type && <p className="m-0 mt-1 text-[12px] text-ink3">{layerType({ layer: n.layer, type: n.type })}</p>}
              {n.edge && (
                <p className="m-0 mt-1 text-[12px] text-ink2">
                  {n.edge.kind.replace('_', ' ')} · {n.edge.tier}
                  {n.edge.dependency === 'conditional' && <span title="Inside a Jinja branch or loop: possible, not certain"> · conditional</span>}
                </p>
              )}
              {n.edge && (n.edge.detail || n.edge.evidence.length > 0) && (
                <details className="mt-1 text-[12px] text-ink2">
                  <summary className="cursor-pointer">Edge evidence ({n.edge.evidence.length})</summary>
                  {n.edge.detail && <p className="m-0 mt-1">{n.edge.detail}</p>}
                  <ul className="m-0 mt-1 list-none p-0">{n.edge.evidence.map((e, i) => <li key={i} className="break-words">{e.tier} · {e.kind} · <span className={mono}>{e.source}</span></li>)}</ul>
                </details>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

const ids = (xs: string[]) => (xs.length ? xs.join(', ') : 'none')

function ConsistencyNote({ c }: { c: Consistency | undefined }) {
  if (!c) return null
  if (c.kind === 'consistent') return <p className="m-0 mt-4 text-[12.5px] text-ink3">Object detail and lineage list the same immediate neighbours.</p>
  if (c.kind === 'not_comparable') return <p className="m-0 mt-4 text-[12.5px] text-ink3">Detail and lineage were not compared. {c.reason}</p>
  return (
    <div role="alert" className="mt-4 rounded-[10px] border border-caution p-3 text-[13px] text-ink">
      <p className="m-0 font-medium text-caution">Object detail and lineage disagree</p>
      <p className="m-0 mt-1 text-ink2">Both responses are from the same catalog version and the lineage is complete, so this is a defect in the API response, not a truncation.</p>
      <ul className="m-0 mt-2 list-disc pl-5 text-ink2">
        <li>Upstream only in detail: {ids(c.upstream.onlyDetail)}. Only in lineage: {ids(c.upstream.onlyLineage)}.</li>
        <li>Downstream only in detail: {ids(c.downstream.onlyDetail)}. Only in lineage: {ids(c.downstream.onlyLineage)}.</li>
      </ul>
    </div>
  )
}

function LineagePanel({ detail, lineage: given, loading, error, consistency, scope, onFollow, onRetry }: {
  detail: CatalogObjectDetail; lineage: CatalogLineage | undefined; loading: boolean; error: ApiError | undefined; consistency: Consistency | undefined
  scope: CatalogScope; onFollow: Follow; onRetry: () => void
}) {
  const focus = detail.object.id
  // A lineage from another catalog version is not evidence about this object: its nodes, edges, truncation and unresolved list are all set aside.
  const lineage = given && given.catalog_version === detail.catalog_version ? given : undefined
  const otherVersion = !!given && !lineage
  const nodes = lineage ? new Map(lineage.nodes.map((n) => [n.id, n])) : undefined
  const neighbour = (n: string, up: boolean): Neighbour => {
    const node = nodes?.get(n)
    return { id: n, name: node?.name, layer: node?.layer, type: node?.type, edge: lineage?.edges.find((e) => e.id === (up ? `${n}->${focus}` : `${focus}->${n}`)) }
  }
  // Without a lineage answer the neighbours still come from the object detail, with no edge information.
  const up = (lineage ? lineage.nodes.filter((n) => (n.hops ?? 0) < 0).map((n) => n.id).sort() : detail.upstream).map((n) => neighbour(n, true))
  const down = (lineage ? lineage.nodes.filter((n) => (n.hops ?? 0) > 0).map((n) => n.id).sort() : detail.downstream).map((n) => neighbour(n, false))
  const incomplete = !!lineage?.truncated
  return (
    <>
      <Panel title="Lineage, one hop" description="Immediate upstream and downstream neighbours. Select one to follow the lineage.">
        {loading && <div role="status" aria-busy="true" aria-label="Loading lineage"><Skeleton className="h-16 w-full" /></div>}
        {error && (
          <>
            <StateMessage compact kind={error.unavailable ? 'unavailable' : 'error'} title="Lineage is unavailable" message={`${error.message} The neighbours below come from the object detail and carry no edge information.`} requestId={error.requestId} onRetry={onRetry} />
          </>
        )}
        {otherVersion && (
          <p role="status" className="m-0 mb-4 rounded-[10px] border border-caution p-3 text-[13px] text-ink">
            <strong className="font-medium text-caution">The lineage is from a different catalog version.</strong> It is not combined with this object. The neighbours below come from the object detail and carry no edge information.
          </p>
        )}
        {incomplete && (
          <p role="status" className="m-0 mb-4 rounded-[10px] border border-caution p-3 text-[13px] text-ink">
            <strong className="font-medium text-caution">Lineage is truncated.</strong> The server reached its node or edge limit, so neighbours may be missing from this view. The API does not report how many were left out.
          </p>
        )}
        {!loading && (
          <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)]">
            <NeighbourList label={incomplete ? 'Upstream (may be incomplete)' : 'Upstream'} items={up} empty="Nothing feeds this object." scope={scope} onFollow={onFollow} />
            <section aria-label="This object" className="min-w-0 rounded-[10px] bg-sunken p-3">
              <h3 className="m-0 mb-2 text-[13px] font-medium text-ink">This object</h3>
              <p className="m-0 text-[13.5px] font-medium text-ink">{detail.object.name}</p>
              <p className={`${mono} m-0 text-ink3`}>{focus}</p>
              <p className="m-0 mt-1 text-[12px] text-ink3">{layerType(detail.object)}</p>
            </section>
            <NeighbourList label={incomplete ? 'Downstream (may be incomplete)' : 'Downstream'} items={down} empty="Nothing reads this object." scope={scope} onFollow={onFollow} />
          </div>
        )}
        {!loading && <ConsistencyNote c={consistency} />}
      </Panel>
      {/* Separate from truncation: unresolved dependencies are references the catalog could not resolve, inside the nodes shown. */}
      <Panel title="Unresolved dependencies" description="References the catalog could not resolve to an object, among the objects in this view. Not the same as a truncated view.">
        {!lineage ? <p className="m-0 text-[13px] text-ink3">{otherVersion ? 'Not shown: the lineage response is from a different catalog version.' : 'Not available without the lineage response.'}</p>
          : lineage.unresolved.length === 0 ? <p className="m-0 text-[13px] text-ink3">None reported for these objects.</p> : (
            <ul className="m-0 grid list-none gap-2 p-0">
              {lineage.unresolved.map((u, i) => (
                <li key={i} className="rounded-[10px] border border-line px-3 py-2 text-[13px] text-ink2">
                  <span className={`${mono} text-ink`}>{u.object_id}</span>
                  <p className="m-0 mt-1"><span className="text-ink3">Expression </span><code className="font-mono text-[12.5px] break-all">{u.expression}</code></p>
                  <p className="m-0">{u.reason}</p><p className="m-0 text-ink3">Source: {u.source}</p>
                </li>
              ))}
            </ul>
          )}
      </Panel>
    </>
  )
}

const COVERAGE = {
  complete: 'Every column is listed.',
  tested_columns_only: 'Only columns that carry a test are listed. Other columns exist but are not known to the catalog.',
  unavailable: 'No column information is available for this object.',
}

function Columns({ o }: { o: CatalogObject }) {
  return (
    <Panel title="Columns" description={COVERAGE[o.column_coverage]}>
      {!o.columns || o.columns.length === 0 ? <p className="m-0 text-[13px] text-ink3">No columns listed.</p> : (
        <div role="region" aria-label="Columns table" tabIndex={0} className="overflow-x-auto">
          <table className="w-full min-w-[32rem] border-collapse">
            <caption className="sr-only">Columns of {o.id}</caption>
            <thead><tr className="border-b border-line"><th scope="col" className={th}>Name</th><th scope="col" className={th}>Type</th><th scope="col" className={th}>Tests</th><th scope="col" className={th}>In approved view</th></tr></thead>
            <tbody>
              {o.columns.map((c) => (
                <tr key={c.name} className="border-b border-line last:border-0">
                  <th scope="row" className={`${td} font-mono text-[12.5px] font-normal text-ink`}>{c.name}</th>
                  <td className={td}>{c.data_type ?? <span className="text-ink3">unknown</span>}</td>
                  <td className={td}>{c.tests.length ? c.tests.join(', ') : <span className="text-ink3">none</span>}</td>
                  <td className={td}>{c.in_approved_projection === null ? <span className="text-ink3">not applicable</span> : c.in_approved_projection ? 'yes' : 'no'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  )
}

function Structure({ o }: { o: CatalogObject }) {
  const metric = o.metric
  return (
    <Panel title="Definition and structure">
      <Facts rows={[
        ['Grain', o.grain ? <>{o.grain.text}<span className="block text-[12px] text-ink3">{o.grain.tier} · {o.grain.source}</span></> : <span className="text-ink3">not established</span>],
        ['Keys', o.keys && o.keys.length ? <ul className="m-0 list-none p-0">{o.keys.map((k, i) => <li key={i}>{k.columns.join(', ')} <span className="text-ink3">({k.kind.replaceAll('_', ' ')} · {k.tier})</span></li>)}</ul> : <span className="text-ink3">none known</span>],
        ['Relationships', o.relationships.length ? <ul className="m-0 list-none p-0">{o.relationships.map((r, i) => <li key={i}><span className={mono}>{r.column}</span> → <span className={mono}>{r.references}.{r.references_column}</span> <span className="text-ink3">({r.tier})</span></li>)}</ul> : <span className="text-ink3">none declared</span>],
        ['Definition file', o.definition ? <><span className={mono}>{o.definition.path}</span><span className={`${mono} block text-ink3`}>sha256 {o.definition.sha256}</span></> : <span className="text-ink3">none</span>],
        ['Serving relation', o.serving_relation ? <span className={mono}>{o.serving_relation}</span> : <span className="text-ink3">none</span>],
        ['Published layer', o.published === null ? <span className="text-ink3">not applicable</span> : o.published ? 'yes' : 'no'],
        ['Observable by the API', o.observable ? 'yes' : 'no'],
      ]} />
      {metric && (
        <div className="mt-5 border-t border-line pt-4">
          <h3 className="m-0 mb-3 text-[13.5px] font-medium text-ink">Metric</h3>
          <Facts rows={[
            ['Definition', metric.definition], ['Unit', metric.unit], ['Documented formula', metric.documented_formula ?? <span className="text-ink3">none</span>],
            ['Inputs', <ul key="i" className="m-0 list-none p-0">{metric.inputs.map((i, n) => <li key={n}><span className={mono}>{i.view}.{i.column}</span> <span className="text-ink3">({i.role}, {i.shape})</span></li>)}</ul>],
            ['Grain', metric.grain], ['Null handling', metric.null_handling], ['Rounding', metric.rounding],
            ['API operations', metric.api_operations.join(', ') || 'none'], ['Implemented in', <span key="p" className={mono}>{metric.implemented_in}</span>],
            ...(metric.notes.length ? [['Notes', <ul key="n" className="m-0 list-disc pl-4">{metric.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>] as [string, React.ReactNode]] : []),
          ]} />
        </div>
      )}
    </Panel>
  )
}

function Evidence({ o }: { o: CatalogObject }) {
  return (
    <Panel title="Evidence" description="How each fact was established. These are tiers of documentation and inspection; none of them is proof that anything ran.">
      {o.evidence.length === 0 ? <p className="m-0 text-[13px] text-ink3">No evidence is recorded for this object.</p> : (
        <ul className="m-0 grid list-none gap-1 p-0 text-[13px] text-ink2">{o.evidence.map((e, i) => <li key={i} className="break-words"><span className="text-ink">{e.tier}</span> · {e.kind} · <span className={mono}>{e.source}</span></li>)}</ul>
      )}
      {o.unavailable.length > 0 && (
        <div className="mt-4">
          <h3 className="m-0 mb-1 text-[13px] font-medium text-ink">Not available for this object</h3>
          <ul className="m-0 list-disc pl-5 text-[13px] text-ink2">{o.unavailable.map((u) => <li key={u}>{u}</li>)}</ul>
        </div>
      )}
    </Panel>
  )
}

/** What the API observed of this one object in the published warehouse. In fixture mode this is a stand-in, and says so. */
function ObjectPublication({ d, summary, fixture }: { d: CatalogObjectDetail; summary: CatalogSummary | undefined; fixture: boolean }) {
  const p = d.publication, agree = publicationAgreement(summary, d)
  const text = p.state === 'not_observable' ? 'Not observable: the API cannot read this object in the published warehouse.'
    : p.state === 'not_observed' ? 'Not observed in the published warehouse.'
      : `Observed in the published warehouse; its columns ${p.columns_match ? 'match' : 'do not match'} the declared columns.`
  return (
    <div className="mt-3 text-[13px] text-ink2">
      <p className="m-0 flex flex-wrap items-center gap-x-3 gap-y-1">
        <span><span className="text-ink3">Publication: </span>{text}</span>
        {fixture && p.state !== 'not_observable' && <Chip tone="accent">Fixture, not read from a warehouse</Chip>}
      </p>
      {p.state === 'observed' && <p className="m-0 mt-1 text-ink3">Dataset <span className={mono}>{p.dataset_version}</span>, published {p.published_at}</p>}
      {agree === 'differs' && <p role="status" className="m-0 mt-1 text-caution">The published dataset differs from the one in the catalog summary (dataset version or publication time): these requests were not one snapshot, so their publication facts are not combined.</p>}
    </div>
  )
}

export function ObjectDetail({ d, summary, fixture, lineage, scope, headingRef, onFollow }: {
  d: CatalogObjectDetail; summary: CatalogSummary | undefined; fixture: boolean; scope: CatalogScope; headingRef: RefObject<HTMLHeadingElement | null>; onFollow: Follow
  lineage: { data: CatalogLineage | undefined; loading: boolean; error: ApiError | undefined; reload: () => void; consistency: Consistency | undefined }
}) {
  const o = d.object
  return (
    <div className="grid gap-4">
      <section aria-label="Object" className="surface min-w-0 rounded-[14px] p-4 md:px-6 md:py-5">
        <h2 ref={headingRef} tabIndex={-1} className="m-0 scroll-mt-24 text-[20px] font-medium tracking-[-0.025em] outline-none">{o.name}</h2>
        <p className={`${mono} m-0 mt-1 text-ink3`}>{o.id}</p>
        <p className="m-0 mt-2 text-[13px] text-ink2">{layerType(o)}</p>
        <p className="m-0 mt-3 max-w-[80ch] text-[14px] leading-relaxed text-ink">{o.description ?? <span className="text-ink3">No description.</span>}</p>
        <ObjectPublication d={d} summary={summary} fixture={fixture} />
        <p className="m-0 mt-3 text-[13px]">
          <a href={`#quality?object_id=${encodeURIComponent(o.id)}`} className="font-medium text-accent underline-offset-4 hover:underline">
            View quality checks for this object
          </a>
        </p>
      </section>
      <LineagePanel detail={d} lineage={lineage.data} loading={lineage.loading} error={lineage.error} consistency={lineage.consistency} scope={scope} onFollow={onFollow} onRetry={lineage.reload} />
      <Structure o={o} />
      <Columns o={o} />
      <Evidence o={o} />
    </div>
  )
}
