import { lazy, Suspense, useMemo, useState } from 'react'
import type { ApiError } from '../api/errors'
import type { AnalyticsApi, Categories, Dataset, Grain } from '../api/types'
import { addDays, longDate } from '../lib/dates'
import { formatBRL, formatCategory, formatInt } from '../lib/format'
import { metric, METRICS, type MetricKey } from '../lib/metrics'
import { useEvidence, useEvidenceSource, type EvidenceItem, type EvidenceSource, type Provenance } from '../state/evidence'
import { useDashboard, type Overview as Loaded, type Range } from '../state/useDashboard'
import { CategoryRanking, CategorySkeleton } from './Categories'
import { Filters } from './Filters'
import { KpiGrid, KpiSkeleton } from './Kpis'
import { ChartSkeleton, Chip, errorState, Panel, StateMessage } from './ui'

// Recharts is the heaviest dependency and sits below the KPIs, so it loads in its own chunk.
const Charts = lazy(() => import('./Charts').then((m) => ({ default: m.Charts })))

const failure = (e: ApiError, retry: () => void, compact?: boolean) => <StateMessage {...errorState(e)} requestId={e.requestId} onRetry={retry} compact={compact} />
const ADJ: Record<Grain, string> = { day: 'daily', week: 'weekly', month: 'monthly' }

interface Requested<T> { data?: T; error?: ApiError }
export interface EvidenceInput {
  /** The overview request for the current scope: dataset, summary and series, loaded together. */
  overview: Requested<Loaded>
  /** Dataset metadata from the last successful load, shown only as last known while the current one is unresolved. */
  known: Dataset
  /** What the controls ask for; facts use the served range once the overview has answered. */
  requested: { range: Range; grain: Grain; page: number; size: number }
  categories: Requested<Categories>
  provenance: Provenance
}

const failed = (e: ApiError) => `failed, ${e.code}${e.requestId ? `, request ${e.requestId}` : ''}`
const status = (r: Requested<unknown>) => (r.data ? 'answered' : r.error ? failed(r.error) : 'pending')

/**
 * Everything the evidence panel can explain on this workspace. Figures come only from responses for the current scope.
 * Until the overview answers, the scope item says the request is pending or failed, labels dataset facts as last known,
 * and marks each raw request with its state, so an unanswered or unsent request never reads as the source of a fact.
 */
export function overviewEvidence({ overview, known, requested, categories, provenance }: EvidenceInput): EvidenceSource {
  const ov = overview.data
  const ds = ov?.dataset ?? known
  const range = ov?.range ?? requested.range
  const grain = ov?.timeseries.grain ?? requested.grain
  const end = addDays(range.endInclusive, 1)
  const q = `start_date=${range.start}&end_date=${end}`
  const during = `for purchases from ${longDate(range.start)} to ${longDate(range.endInclusive)}`
  const interval = { label: 'Interval, end excluded', value: `${range.start} to ${end}` }
  const version = { label: 'Dataset version', value: ds.dataset_version }
  const lastKnown = (label: string) => (ov ? label : `Last known ${label.toLowerCase()}`)
  const page = categories.data ? { page: categories.data.page, size: categories.data.page_size } : { page: requested.page, size: requested.size }
  // The overview is three requests loaded together; an error does not say which one failed, so none is blamed.
  const ovState = ov ? 'answered' : overview.error ? 'outcome unknown, the overview load failed' : 'pending'
  const raw = [
    `GET /api/v1/dataset  (${ovState})`, `GET /api/v1/summary?${q}  (${ovState})`, `GET /api/v1/timeseries?${q}&grain=${grain}  (${ovState})`,
    `GET /api/v1/categories?${q}&page=${page.page}&page_size=${page.size}  (${ov ? status(categories) : 'not sent, waits for the overview'})`,
  ]
  const scope: EvidenceItem = {
    id: 'scope', kind: 'Workspace scope', title: 'Executive overview',
    summary: ov ? `Delivered merchandise performance ${during}, in ${ADJ[grain]} buckets.`
      : overview.error ? `The request ${during} failed (${overview.error.code}). No figures are shown for it. Dataset facts below are last known, from an earlier response.`
        : `Loading delivered merchandise performance ${during}. Dataset facts below are last known, from an earlier response.`,
    why: 'Historical purchase cohorts from a published snapshot, not live data. The first and last periods may be incomplete, and recent orders may still lack delivery or review follow-up.',
    facts: [
      ...(ov ? [] : [{ label: 'Status', value: overview.error ? failed(overview.error).replace(/^f/, 'F') : 'Loading' }]),
      { label: lastKnown('Dataset version'), value: ds.dataset_version }, { label: lastKnown('Source'), value: ds.source === 'synthetic' ? 'Synthetic demo data' : 'Olist public dataset' },
      { label: lastKnown('Published'), value: longDate(ds.published_at.slice(0, 10)) }, { label: lastKnown('Coverage, end excluded'), value: `${ds.coverage.start_date} to ${ds.coverage.end_date}` },
      ov ? interval : { label: 'Requested interval, end excluded', value: interval.value }, { label: ov ? 'Grain' : 'Requested grain', value: grain }, { label: lastKnown('Currency'), value: ds.currency },
    ],
    raw,
    provenance,
  }
  const items: Record<string, EvidenceItem> = {}
  if (ov) {
    const m = ov.summary.metrics
    for (const d of METRICS) {
      items[`metric:${d.key}`] = {
        id: `metric:${d.key}`, kind: 'Metric', title: d.label, value: d.exact?.(m) ?? d.value(m),
        summary: `${d.value(m)} ${during}. ${d.note(m)}.`, why: d.definition,
        facts: [...d.inputs(m), interval, version, { label: 'API field', value: `metrics.${d.key}` }],
        raw: [`GET /api/v1/summary?${q}`, `metrics.${d.key} = ${JSON.stringify(m[d.key])}`], provenance,
      }
    }
    const cats = categories.data
    if (cats) {
      const first = (cats.page - 1) * cats.page_size
      cats.items.forEach((c, i) => {
        items[`category:${c.category_code}`] = {
          id: `category:${c.category_code}`, kind: 'Category', title: formatCategory(c.category_label), value: formatBRL(c.gmv_brl),
          summary: `Ranked ${first + i + 1} of ${formatInt(cats.total_items)} categories by delivered merchandise GMV ${during}.`,
          why: 'Delivered item rows and the sum of their prices. The unknown category is included, and one order can span several categories.',
          facts: [{ label: 'Rank', value: String(first + i + 1) }, { label: 'Delivered items', value: formatInt(c.items_sold) }, { label: 'GMV', value: formatBRL(c.gmv_brl) }, { label: 'Category code', value: c.category_code },
            { label: 'Interval, end excluded', value: `${cats.start_date} to ${cats.end_date}` }, { label: 'Dataset version', value: cats.dataset_version }],
          raw: [`GET /api/v1/categories?start_date=${cats.start_date}&end_date=${cats.end_date}&page=${cats.page}&page_size=${cats.page_size}`], provenance,
        }
      })
    }
  }
  return { scope, items }
}

export function Overview({ api, mode }: { api: AnalyticsApi; mode: 'mock' | 'real' }) {
  const d = useDashboard(api)
  const ev = useEvidence()
  const [selected, setSelected] = useState<MetricKey>('gmv_brl')
  const ds = d.dataset
  const ov = d.overview.data
  const cats = d.categories.data
  const synthetic = mode === 'mock' || ds?.source === 'synthetic'

  const { error: ovError } = d.overview, { error: catError } = d.categories
  const source = useMemo(
    () => (ds && d.range ? overviewEvidence({
      overview: { data: ov, error: ovError }, known: ds, requested: { range: d.range, grain: d.grain, page: d.page, size: d.pageSize },
      categories: { data: cats, error: catError }, provenance: mode === 'mock' ? 'mock' : 'api',
    }) : undefined),
    [ds, d.range, d.grain, d.page, d.pageSize, ov, ovError, cats, catError, mode],
  )
  useEvidenceSource(source)
  // Plotting is the KPI's job. It also becomes the evidence subject, but the panel only follows when already open.
  const choose = (k: MetricKey) => { setSelected(k); ev.inspect(`metric:${k}`, false) }
  const inspected = ev.open ? ev.selectedId : undefined

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
        <div className="min-w-0">
          <h1 className="m-0 text-[26px] font-medium leading-[1.15] tracking-[-0.035em] md:text-[30px]">Executive overview</h1>
          <p className="m-0 mt-1 text-[13px] text-ink2">
            {d.range ? `Purchases from ${longDate(d.range.start)} to ${longDate(d.range.endInclusive)}, in ${ADJ[d.grain]} buckets. A published snapshot, not live data.` : 'Delivered merchandise performance'}
          </p>
        </div>
        {synthetic && <Chip tone="accent">Synthetic demo data</Chip>}
      </div>

      {!ds && d.overview.error ? (
        <Panel title="Dataset" className="mt-5">{failure(d.overview.error, d.overview.reload)}</Panel>
      ) : !ds || !d.range ? (
        <div className="mt-5"><KpiSkeleton /></div>
      ) : (
        <>
          <div className="surface mt-5 rounded-[12px] px-3 py-2 md:px-4">
            <Filters key={`${d.range.start}|${d.range.endInclusive}`} coverage={ds.coverage} range={d.range} grain={d.grain} onRange={d.changeRange} onGrain={d.setGrain} />
          </div>

          <section aria-label="Key metrics" className="mt-4">
            {ov ? <KpiGrid m={ov.summary.metrics} selected={selected} inspected={inspected?.startsWith('metric:') ? inspected.slice(7) : undefined} onSelect={choose} /> : d.overview.error ? <Panel title="Key metrics">{failure(d.overview.error, d.overview.reload)}</Panel> : <KpiSkeleton />}
          </section>

          <Panel title="History" className="mt-4" description={`${metric(selected).label} in ${ADJ[d.grain]} buckets, beside ${selected === 'orders_placed' ? 'merchandise GMV' : 'order volume'} for context. Select a figure above to plot it.`}>
            {ov && ov.summary.metrics.orders_placed === 0 ? (
              <StateMessage kind="empty" message="No orders were placed in this date range. Choose another range to see history." compact />
            ) : ov ? (
              <Suspense fallback={<ChartSkeleton />}>
                <Charts ts={ov.timeseries} summary={ov.summary.metrics} selected={selected} />
              </Suspense>
            ) : d.overview.error ? failure(d.overview.error, d.overview.reload, true) : <ChartSkeleton />}
          </Panel>

          <Panel title="Product categories" className="mt-4" description="Top categories by delivered merchandise GMV. Select a row to see its evidence.">
            {cats && cats.items.length > 0 ? (
              <CategoryRanking data={cats} onPage={d.setPage} pageSize={d.pageSize} onPageSize={d.changePageSize} inspected={inspected?.startsWith('category:') ? inspected.slice(9) : undefined} onInspect={(code) => ev.inspect(`category:${code}`)} />
            ) : cats ? (
              <StateMessage kind="empty" message="No delivered items in this range, or this page is past the end of the ranking." compact onRetry={d.page > 1 ? () => d.setPage(1) : undefined} />
            ) : d.categories.error ? failure(d.categories.error, d.categories.reload, true) : <CategorySkeleton />}
          </Panel>

          <footer className="mt-6 flex max-w-[80ch] gap-2.5 text-xs leading-relaxed text-ink3 [overflow-wrap:anywhere]">
            <p className="m-0">
              Historical purchase cohorts from a published snapshot, not live data. The first and last periods may be incomplete, and recent orders may still lack delivery or review follow-up.{' '}
              {ov ? 'Dataset' : 'Last known dataset'} {ds.dataset_version}, source {ds.source}, published {longDate(ds.published_at.slice(0, 10))}. Amounts are in BRL. GMV is delivered merchandise value before costs, taxes and refunds, so it is not revenue or profit.
            </p>
          </footer>
        </>
      )}
    </>
  )
}
