import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import App from './App'
import { validatedCatalog } from './api/catalog-validate'
import type { CatalogApi, CatalogLineage, CatalogObjectDetail, CatalogSummary } from './api/catalog-types'
import { createApi } from './api/config'
import { ApiError } from './api/errors'
import { validatedLab } from './api/lab-validate'
import { createMockApi } from './mock/api'
import { CATALOG_FIXTURE, createMockCatalogApi, type CatalogScenario } from './mock/catalog'
import { createMockLabApi } from './mock/lab'

const fixture = (s?: CatalogScenario) => validatedCatalog(createMockCatalogApi(s, { latency: 0 }))
const mount = (catalog: CatalogApi | null = fixture(), mode: 'mock' | 'real' = 'mock') =>
  render(<App api={createMockApi(undefined, { latency: 0 })} lab={validatedLab(createMockLabApi(undefined, { latency: 0 }))} catalog={catalog ?? undefined} mode={mode} />)
const go = (hash: string) => { window.location.hash = hash }
const list = () => screen.findByRole('list', { name: 'Catalog objects' })
const detailHeading = (name: string) => screen.findByRole('heading', { level: 2, name })
/** An API whose lineage answers are rewritten, to show how the UI treats answers a real server could give. */
const withLineage = (f: (l: CatalogLineage) => CatalogLineage, s?: CatalogScenario): CatalogApi => {
  const base = fixture(s)
  return { ...base, getLineage: async (...a) => f(structuredClone(await base.getLineage(...a))) }
}
const dropOneDownstream = (l: CatalogLineage) => {
  const gone = l.nodes.find((n) => (n.hops ?? 0) > 0)!.id
  return { ...l, nodes: l.nodes.filter((n) => n.id !== gone), edges: l.edges.filter((e) => e.source !== gone && e.target !== gone) }
}

beforeEach(() => go('#catalog'))
afterEach(() => go(''))

test('opens from the Trust group and says the data is a fixture, with the fixture-only publication evidence', async () => {
  const user = userEvent.setup()
  go('')
  mount()
  await user.click(await screen.findByRole('link', { name: /Catalog/ }))
  expect(await screen.findByRole('heading', { level: 1, name: 'Data Catalog' })).toBeInTheDocument()
  expect(screen.getByText(/Fixture data: generated catalog, no warehouse observed/)).toBeInTheDocument()
  const pub = await screen.findByRole('region', { name: 'Publication evidence' })
  expect(within(pub).getByText('Fixture only, no warehouse was observed')).toBeInTheDocument()
  expect(within(pub).getByText(/never that a transformation ran/)).toBeInTheDocument()
  await user.click(within(pub).getByText('About this fixture'))
  expect(within(pub).getByText(CATALOG_FIXTURE.source_commit)).toBeInTheDocument()
  expect(within(pub).getByText('skipped')).toBeInTheDocument() // the dbt manifest cross-check
  expect(screen.getByText(CATALOG_FIXTURE.catalog_version)).toBeInTheDocument()
})

test('real mode shows no fixture label', async () => {
  mount(fixture(), 'real')
  await screen.findByRole('region', { name: 'Publication evidence' })
  expect(screen.queryByText(/Fixture/)).not.toBeInTheDocument()
})

test('search states which loaded objects it covers, filters them, and keeps the query in the URL', async () => {
  const user = userEvent.setup()
  mount()
  expect(await within(await list()).findAllByRole('link')).toHaveLength(50)
  expect(screen.getByText(/Search covers the 50 loaded objects, by id, name and description\. It does not search columns or lineage\./)).toBeInTheDocument()
  await user.type(screen.getByRole('searchbox', { name: 'Search' }), 'daily kpis')
  expect(within(await list()).getAllByRole('link').map((a) => a.textContent)).toEqual(expect.arrayContaining([expect.stringContaining('gold.daily_kpis')]))
  expect(screen.getByText(/ 2 matches\./)).toBeInTheDocument()
  expect(window.location.hash).toBe('#catalog?q=daily+kpis')
  await user.clear(screen.getByRole('searchbox', { name: 'Search' }))
  await user.type(screen.getByRole('searchbox', { name: 'Search' }), 'zzzz')
  expect(await screen.findByText('No loaded object matches')).toBeInTheDocument()
})

test('layer and type filters are server filters, and the scope line says which objects are loaded', async () => {
  const user = userEvent.setup()
  mount()
  await list()
  await user.selectOptions(screen.getByRole('combobox', { name: 'Layer' }), 'gold')
  await screen.findByText(/Search covers the 10 loaded objects \(layer gold\)/)
  expect(within(await list()).getAllByRole('link')).toHaveLength(10)
  expect(window.location.hash).toBe('#catalog?layer=gold')
  await user.selectOptions(screen.getByRole('combobox', { name: 'Type' }), 'metric')
  expect(await screen.findByText('No objects match these filters')).toBeInTheDocument() // a gold metric does not exist
  expect(screen.queryByText('The catalog has no objects')).not.toBeInTheDocument()
  expect(window.location.hash).toBe('#catalog?layer=gold&type=metric')
})

test('a catalog larger than the load cap says search cannot reach the rest', async () => {
  const base = fixture()
  const big: CatalogApi = { ...base, listObjects: async (_f, page) => ({ catalog_version: CATALOG_FIXTURE.catalog_version, page, page_size: 100, total_items: 5000, items: Array.from({ length: 100 }, (_, i) => ({ id: `gold.o${page}_${i}`, name: `o${page}_${i}`, layer: 'gold', type: 'table', description: null })) }) }
  mount(big)
  expect(await screen.findByText(/The catalog has 5000 matching objects; only the first 1000 are loaded, so search cannot reach the rest\./)).toBeInTheDocument()
})

test('an object opens with its details and its one-hop upstream and downstream, and following a neighbour moves focus and the URL', async () => {
  const user = userEvent.setup()
  mount()
  await user.click(within(await list()).getByRole('link', { name: /gold\.daily_kpis/ }))
  expect(await detailHeading('daily_kpis')).toBeInTheDocument()
  expect(window.location.hash).toBe('#catalog?object=gold.daily_kpis')
  const up = await screen.findByRole('region', { name: 'Upstream' }), down = screen.getByRole('region', { name: 'Downstream' })
  expect(within(up).getByRole('link', { name: /gold\.fct_orders/ })).toBeInTheDocument()
  expect(within(down).getByRole('link', { name: /reporting\.v_daily_kpis/ })).toBeInTheDocument()
  expect(within(down).getAllByText(/release|serve/).length).toBeGreaterThan(0) // edge kind and tier are shown
  expect(screen.getByRole('table', { name: /Columns of gold\.daily_kpis/ })).toBeInTheDocument()
  await user.click(within(down).getByRole('link', { name: /reporting\.v_daily_kpis/ }))
  const next = await detailHeading('v_daily_kpis')
  expect(window.location.hash).toBe('#catalog?object=reporting.v_daily_kpis')
  await waitFor(() => expect(next).toHaveFocus())
})

test('keyboard: Tab reaches the object links and Enter opens one', async () => {
  const user = userEvent.setup()
  mount()
  const first = (await within(await list()).findAllByRole('link'))[0]
  first.focus()
  await user.keyboard('{Enter}')
  expect(await screen.findByRole('heading', { level: 2, name: first.querySelector('span')!.textContent! })).toBeInTheDocument()
  expect(window.location.hash).toContain('object=bronze.batches')
})

test('Back returns to the previous object', async () => {
  const user = userEvent.setup()
  go('#catalog?object=gold.daily_kpis')
  mount()
  await detailHeading('daily_kpis')
  await user.click(within(await screen.findByRole('region', { name: 'Downstream' })).getByRole('link', { name: /reporting\.v_daily_kpis/ }))
  await detailHeading('v_daily_kpis')
  window.history.back()
  expect(await detailHeading('daily_kpis')).toBeInTheDocument()
})

test('a deep link restores filters, search and object, and a metric shows its provenance', async () => {
  go('#catalog?layer=metric&q=gmv&object=metric.gmv_brl')
  mount()
  expect(await detailHeading('gmv_brl')).toBeInTheDocument()
  expect(screen.getByRole('combobox', { name: 'Layer' })).toHaveValue('metric')
  expect(screen.getByRole('searchbox', { name: 'Search' })).toHaveValue('gmv')
  expect(await screen.findByText('Metric')).toBeInTheDocument()
  expect(screen.getByText('Documented formula')).toBeInTheDocument()
})

test('observable views show their publication as fixture-only; others say not observable', async () => {
  go('#catalog?object=reporting.v_daily_kpis')
  mount()
  await detailHeading('v_daily_kpis')
  expect(await screen.findByText(/Observed in the published warehouse; its columns match/)).toBeInTheDocument()
  expect(screen.getAllByText('Fixture, not read from a warehouse').length).toBeGreaterThan(0)
  go('#catalog?object=silver.orders')
  expect(await screen.findByText(/Not observable: the API cannot read this object/)).toBeInTheDocument()
  expect(screen.queryByText('Fixture, not read from a warehouse')).not.toBeInTheDocument() // nothing was observed, so no fixture observation is implied
})

test('a different dataset_version between the summary and the object is reported, not combined', async () => {
  const base = fixture()
  const skew: CatalogApi = { ...base, getObject: async (id, s) => { const d = structuredClone(await base.getObject(id, s)); d.publication.dataset_version = 'synthetic-other'; return d } }
  go('#catalog?object=reporting.v_daily_kpis')
  mount(skew)
  expect(await screen.findByText(/The published dataset differs from the one in the catalog summary/)).toBeInTheDocument()
})

test('the same dataset_version published at a different time is also reported, not combined', async () => {
  const base = fixture()
  const later: CatalogApi = { ...base, getObject: async (id, s) => { const d = structuredClone(await base.getObject(id, s)); d.publication.published_at = '2020-01-11T00:00:00Z'; return d } }
  go('#catalog?object=reporting.v_daily_kpis')
  mount(later)
  expect(await screen.findByText(/The published dataset differs from the one in the catalog summary/)).toBeInTheDocument()
})

test('an equal version and instant raise no publication warning', async () => {
  go('#catalog?object=reporting.v_daily_kpis')
  mount()
  await screen.findByText(/Observed in the published warehouse; its columns match/)
  expect(screen.queryByText(/The published dataset differs/)).not.toBeInTheDocument()
})

describe('truncation and unresolved dependencies are separate surfaces', () => {
  test('a truncated answer shows the banner and marks the lists incomplete, with no invented count and no mismatch claim', async () => {
    go('#catalog?object=gold.fct_orders')
    mount(fixture('truncated'))
    const banner = await screen.findByText(/Lineage is truncated\./)
    expect(banner.parentElement).toHaveTextContent(/does not report how many were left out/)
    expect(banner.parentElement?.textContent).not.toMatch(/\d/) // no number of omitted nodes, no limit
    expect(screen.getByRole('region', { name: 'Upstream (may be incomplete)' })).toBeInTheDocument()
    expect(screen.getByText(/Detail and lineage were not compared\. The lineage is truncated/)).toBeInTheDocument()
    expect(screen.queryByText('Object detail and lineage disagree')).not.toBeInTheDocument()
    expect(screen.getByText('None reported for these objects.')).toBeInTheDocument()
  })
  test('unresolved dependencies list in their own panel without a truncation banner', async () => {
    go('#catalog?object=silver.orders')
    mount(fixture('unresolved'))
    const panel = await screen.findByRole('region', { name: 'Unresolved dependencies' })
    expect(await within(panel).findByText(/ref\(var\('orders_model'\)\)/)).toBeInTheDocument()
    expect(within(panel).getAllByText(/synthetic fixture scenario/)).toHaveLength(2)
    expect(screen.queryByText(/Lineage is truncated/)).not.toBeInTheDocument()
  })
  test('with neither, both stay quiet and the neighbours agree', async () => {
    go('#catalog?object=gold.fct_orders')
    mount()
    expect(await screen.findByText('Object detail and lineage list the same immediate neighbours.')).toBeInTheDocument()
    expect(screen.queryByText(/Lineage is truncated/)).not.toBeInTheDocument()
  })
})

describe('the detail/lineage mismatch rule', () => {
  test('flags a neighbour the detail has and a complete, comparable lineage lacks', async () => {
    go('#catalog?object=gold.fct_orders')
    mount(withLineage(dropOneDownstream))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Object detail and lineage disagree')
    expect(alert).toHaveTextContent(/Downstream only in detail: (?!none)/)
  })
  test('does not flag the same difference when the lineage says it is truncated', async () => {
    go('#catalog?object=gold.fct_orders')
    mount(withLineage((l) => ({ ...dropOneDownstream(l), truncated: true })))
    expect(await screen.findByText(/Lineage is truncated/)).toBeInTheDocument()
    expect(screen.queryByText('Object detail and lineage disagree')).not.toBeInTheDocument()
  })
  test('does not flag a lineage from another catalog version, and warns that the catalog changed', async () => {
    go('#catalog?object=gold.fct_orders')
    mount(withLineage((l) => ({ ...dropOneDownstream(l), catalog_version: 'f'.repeat(64) })))
    expect(await screen.findByText(/The two responses come from different catalog versions/)).toBeInTheDocument()
    expect(screen.getByText(/The catalog changed while this page was open/)).toBeInTheDocument()
    expect(screen.queryByText('Object detail and lineage disagree')).not.toBeInTheDocument()
  })
})

describe('loading, empty and error states', () => {
  test('loading shows skeletons while the catalog is in flight', async () => {
    mount(validatedCatalog(createMockCatalogApi(undefined, { latency: 200 })))
    expect(screen.getByRole('status', { name: 'Loading objects' })).toBeInTheDocument()
    expect(screen.getByRole('status', { name: 'Loading catalog summary' })).toBeInTheDocument()
    await list()
  })
  test('an empty catalog says so', async () => {
    mount(fixture('empty'))
    expect(await screen.findByText('The catalog has no objects')).toBeInTheDocument()
  })
  test('an error and an outage are distinguished, and retry recovers', async () => {
    const user = userEvent.setup()
    let down = true
    const base = fixture()
    const flaky: CatalogApi = { ...base, listObjects: async (...a) => { if (down) throw new (await import('./api/errors')).ApiError(503, 'DATA_UNAVAILABLE', 'Catalog metadata is temporarily unavailable.', 'rid-5'); return base.listObjects(...a) } }
    mount(flaky)
    expect(await screen.findByText('Objects could not be loaded')).toBeInTheDocument()
    expect(screen.getByText('Request ID rid-5')).toBeInTheDocument()
    down = false
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await list()).toBeInTheDocument()
  })
  test('the error scenario fails visibly in every region', async () => {
    mount(fixture('error'))
    expect(await screen.findByText('The catalog summary could not be loaded')).toBeInTheDocument()
    expect(await screen.findByText('Objects could not be loaded')).toBeInTheDocument()
  })
  test('an unknown object id is Not found, not an error, and can be cleared', async () => {
    const user = userEvent.setup()
    go('#catalog?object=gold.nope')
    mount()
    expect(await screen.findByText('No such object')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Clear selection' }))
    expect(await screen.findByText('Select an object')).toBeInTheDocument()
    expect(window.location.hash).toBe('#catalog')
  })
  test('a failed lineage keeps the detail and falls back to the neighbours it knows, without edge information', async () => {
    const base = fixture()
    const { ApiError } = await import('./api/errors')
    go('#catalog?object=gold.daily_kpis')
    mount({ ...base, getLineage: async () => { throw new ApiError(503, 'DATA_UNAVAILABLE', 'Lineage is down.', 'rid-6') } })
    expect(await screen.findByText('Lineage is unavailable')).toBeInTheDocument()
    expect(within(await screen.findByRole('region', { name: 'Downstream' })).getByRole('link', { name: /reporting\.v_daily_kpis/ })).toBeInTheDocument()
    expect(screen.getByText('Not available without the lineage response.')).toBeInTheDocument()
    expect(screen.queryByText('Object detail and lineage disagree')).not.toBeInTheDocument()
  })
  test('a Catalog that is not wired says nothing was requested', async () => {
    mount(null)
    expect(await screen.findByText('The Catalog is not connected')).toBeInTheDocument()
  })
})

const withDetail = (f: (d: CatalogObjectDetail) => CatalogObjectDetail): CatalogApi => {
  const base = fixture()
  return { ...base, getObject: async (...a) => f(structuredClone(await base.getObject(...a))) }
}
const withSummary = (f: (s: CatalogSummary) => CatalogSummary): CatalogApi => {
  const base = fixture()
  return { ...base, getSummary: async (...a) => f(structuredClone(await base.getSummary(...a))) }
}

describe('evidence from another catalog version is not combined', () => {
  test('a lineage from another version is set aside whole: no edges, truncation or unresolved list, and the neighbours come from the detail', async () => {
    go('#catalog?object=silver.orders')
    mount(withLineage((l) => ({ ...l, catalog_version: 'f'.repeat(64), truncated: true }), 'unresolved'))
    expect(await screen.findByText('The lineage is from a different catalog version.')).toBeInTheDocument()
    expect(screen.queryByText(/Lineage is truncated/)).not.toBeInTheDocument()
    expect(screen.queryByText(/ref\(var/)).not.toBeInTheDocument()
    expect(screen.getByText('Not shown: the lineage response is from a different catalog version.')).toBeInTheDocument()
    const down = screen.getByRole('region', { name: 'Downstream' })
    expect(within(down).getAllByRole('link').length).toBeGreaterThan(0)
    expect(within(down).queryByText(/(ingest|transform|release|serve|metric input) · /)).not.toBeInTheDocument() // no edge information
    expect(screen.getByText(/The catalog changed while this page was open/)).toBeInTheDocument()
  })
  test('an object publication from another catalog version than the summary is not compared with it', async () => {
    go('#catalog?object=reporting.v_daily_kpis')
    mount(withDetail((d) => { d.catalog_version = 'e'.repeat(64); d.publication.dataset_version = 'synthetic-other'; return d }))
    await screen.findByText(/Observed in the published warehouse; its columns match/)
    expect(screen.getByText(/The catalog changed while this page was open/)).toBeInTheDocument()
    expect(screen.queryByText(/The published dataset differs/)).not.toBeInTheDocument()
  })
  test('an object that was not observed is not compared with the summary, even when it names another dataset', async () => {
    go('#catalog?object=reporting.v_daily_kpis')
    mount(withDetail((d) => { d.publication = { state: 'not_observed', columns_match: null, dataset_version: 'synthetic-other', published_at: '2020-01-11T00:00:00Z' }; return d }))
    await screen.findByText('Not observed in the published warehouse.')
    expect(screen.queryByText(/The published dataset differs/)).not.toBeInTheDocument()
  })
})

describe('focus follows only a navigation that happened here', () => {
  const links = async (re: RegExp) => within(await list()).getByRole('link', { name: re })
  test('the detail heading clears the sticky header when focus scrolls it into view', async () => {
    go('#catalog?object=gold.daily_kpis')
    mount()
    // The header is 57px tall; scroll-mt-24 is 96px. jsdom has no layout, so the class is what can be checked here; the pixels were measured in a browser.
    expect(await detailHeading('daily_kpis')).toHaveClass('scroll-mt-24')
  })
  test('a request that fails does not leave focus waiting for the next object that happens to open', async () => {
    const user = userEvent.setup()
    const base = fixture()
    mount({ ...base, getObject: async (id, s) => { if (id === 'gold.fct_orders') throw new ApiError(503, 'DATA_UNAVAILABLE', 'Down.', 'rid-7'); return base.getObject(id, s) } })
    await user.click(await links(/gold\.fct_orders/))
    expect(await screen.findByText('The object could not be loaded')).toBeInTheDocument()
    go('#catalog?object=gold.dim_date') // Back, a typed address or a shared link: not a click on a link in this page
    expect(await detailHeading('dim_date')).not.toHaveFocus()
  })
  test('a modified click opens elsewhere, so it does not claim focus for the next object', async () => {
    const user = userEvent.setup()
    mount()
    const link = await links(/gold\.daily_kpis/)
    // A browser opens a Ctrl-click in a new tab and leaves this page where it is; jsdom would follow the link, so the default action is cancelled after React has seen the click.
    const stay = (e: Event) => e.preventDefault()
    document.addEventListener('click', stay)
    await user.keyboard('{Control>}'); await user.click(link); await user.keyboard('{/Control}')
    document.removeEventListener('click', stay)
    expect(window.location.hash).toBe('#catalog')
    go('#catalog?object=gold.dim_date')
    expect(await detailHeading('dim_date')).not.toHaveFocus()
  })
  test('an ordinary click still moves focus to the detail it opened', async () => {
    const user = userEvent.setup()
    mount()
    await user.click(await links(/gold\.daily_kpis/))
    const h = await detailHeading('daily_kpis')
    await waitFor(() => expect(h).toHaveFocus())
  })
})

describe('layout and headings in exceptional states', () => {
  test('identifiers break anywhere, so a narrow screen does not scroll sideways (measured at 320px in a browser)', async () => {
    go('#catalog?object=metric.gmv_brl')
    mount()
    expect(await screen.findByText('reporting.v_daily_category_sales.gmv_brl')).toHaveClass('break-all')
    go('#catalog?object=gold.fct_orders')
    const sources = await screen.findAllByText(/^warehouse\/dbt\/models\/gold\/fct_orders\.sql/)
    expect(sources.length).toBeGreaterThan(0)
    sources.forEach((el) => expect(el).toHaveClass('break-all'))
  })
  const levels = () => [...document.querySelectorAll('main h1, main h2, main h3, main h4')].map((h) => Number(h.tagName[1]))
  const noSkips = (xs: number[]) => xs.length > 0 && xs.every((l, i) => (i === 0 ? l === 1 : l <= xs[i - 1] + 1))
  test('with nothing selected, an unknown object or a failed object, no heading level is skipped', async () => {
    mount()
    await screen.findByText('Select an object')
    await screen.findByRole('region', { name: 'Publication evidence' })
    expect(screen.getByRole('heading', { level: 2, name: 'Select an object' })).toBeInTheDocument()
    expect(noSkips(levels())).toBe(true)
    go('#catalog?object=gold.nope')
    expect(await screen.findByRole('heading', { level: 2, name: 'No such object' })).toBeInTheDocument()
    expect(noSkips(levels())).toBe(true)
  })
  test('a failed object or summary is an h2 of its own section', async () => {
    go('#catalog?object=gold.fct_orders')
    const base = fixture()
    mount({ ...base, getObject: async () => { throw new ApiError(500, 'INTERNAL_ERROR', 'Broken.', 'rid-8') }, getSummary: async () => { throw new ApiError(500, 'INTERNAL_ERROR', 'Broken.', 'rid-9') } })
    expect(await screen.findByRole('heading', { level: 2, name: 'The object could not be loaded' })).toBeInTheDocument()
    expect(await screen.findByRole('heading', { level: 2, name: 'The catalog summary could not be loaded' })).toBeInTheDocument()
    expect(noSkips(levels())).toBe(true)
  })
  test('the error scenario, where every region fails, skips no level', async () => {
    mount(fixture('error'))
    await screen.findByText('The catalog summary could not be loaded')
    await screen.findByText('Objects could not be loaded')
    expect(noSkips(levels())).toBe(true)
  })
  test('a Catalog that is not connected leads with a level 1 heading', async () => {
    mount(null)
    expect(await screen.findByRole('heading', { level: 1, name: 'The Catalog is not connected' })).toBeInTheDocument()
  })
})

describe('optional dataset metadata', () => {
  const heading = async () => (await screen.findByRole('region', { name: 'Catalog' })).textContent ?? ''
  test('missing name, license and attribution never print "undefined"', async () => {
    mount(withSummary((s) => ({ ...s, dataset: {} })))
    expect(await heading()).not.toMatch(/undefined|null/)
  })
  test('what is present is still shown', async () => {
    mount(withSummary((s) => ({ ...s, dataset: { name: 'Olist sample', attribution: 'Olist' } })))
    expect(await heading()).toContain('Olist sample. Olist.')
  })
  test('with all three it reads as before', async () => {
    mount(withSummary((s) => ({ ...s, dataset: { name: 'N', license: 'L', attribution: 'A' } })))
    expect(await heading()).toContain('N. L, A.')
  })
})

test('real mode asks only the API, shows no fixture, and does not fall back to it when the API fails', async () => {
  const urls: string[] = []
  vi.stubGlobal('fetch', async (url: unknown) => {
    urls.push(String(url))
    return new Response(JSON.stringify({ error: { code: 'DATA_UNAVAILABLE', message: 'Catalog metadata is temporarily unavailable.', request_id: 'rid-real' } }), { status: 503 })
  })
  try {
    const setup = createApi({ VITE_API_MODE: 'real', VITE_API_BASE_URL: 'http://api.test' }, '')
    render(<App api={setup.api} lab={setup.lab} catalog={setup.catalog} mode={setup.mode} />)
    expect(await screen.findByText('The catalog summary could not be loaded')).toBeInTheDocument()
    expect(await screen.findByText('Objects could not be loaded')).toBeInTheDocument()
    expect(screen.queryByText(/Fixture/)).not.toBeInTheDocument()
    expect(screen.queryByRole('list', { name: 'Catalog objects' })).not.toBeInTheDocument()
    expect(screen.queryByText(/gold\.fct_orders|3d887cb|a86acaeb/)).not.toBeInTheDocument()
    expect(urls.filter((u) => u.startsWith('http://api.test/api/v1/catalog')).length).toBeGreaterThan(0)
    expect(urls.every((u) => u.startsWith('http://api.test/api/v1/'))).toBe(true)
  } finally { vi.unstubAllGlobals() }
})
