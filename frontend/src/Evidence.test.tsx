import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import App from './App'
import { ApiError } from './api/errors'
import type { AnalyticsApi, Summary } from './api/types'
import { validated } from './api/validate'
import { validatedLab } from './api/lab-validate'
import { overviewEvidence, type EvidenceInput } from './components/Overview'
import { createMockApi } from './mock/api'
import { createMockLabApi } from './mock/lab'
import { loadCategories, loadOverview } from './state/useDashboard'

const api = createMockApi(undefined, { latency: 0 })
const signal = new AbortController().signal
const fact = (e: { facts: { label: string; value: string }[] }, label: string) => e.facts.find((f) => f.label === label)?.value

async function answered() {
  const ov = await loadOverview(api, undefined, 'day', signal)
  const cats = await loadCategories(api, ov.dataset, ov.range, 1, 10, signal)
  const input: EvidenceInput = {
    overview: { data: ov }, known: ov.dataset, requested: { range: ov.range, grain: 'day', page: 1, size: 10 },
    categories: { data: cats }, provenance: 'mock',
  }
  return { ov, cats, input }
}

test('answered responses give verified facts, and every raw request says it was answered', async () => {
  const { ov, input } = await answered()
  const { scope, items } = overviewEvidence(input)
  expect(fact(scope, 'Dataset version')).toBe(ov.dataset.dataset_version)
  expect(fact(scope, 'Status')).toBeUndefined()
  expect(scope.raw!.every((r) => r.endsWith('(answered)'))).toBe(true)
  expect(items['metric:gmv_brl']).toBeDefined()
  expect(Object.keys(items).some((k) => k.startsWith('category:'))).toBe(true)
})

test('while loading, dataset facts are last known, requests are pending and categories are not sent', async () => {
  const { ov, input } = await answered()
  const range = { start: '2018-01-01', endInclusive: '2018-01-31' }
  const { scope, items } = overviewEvidence({ ...input, overview: {}, categories: {}, requested: { ...input.requested, range, grain: 'week' } })
  expect(scope.summary).toMatch(/^Loading/)
  expect(fact(scope, 'Status')).toBe('Loading')
  expect(fact(scope, 'Dataset version')).toBeUndefined()
  expect(fact(scope, 'Last known dataset version')).toBe(ov.dataset.dataset_version)
  expect(fact(scope, 'Requested interval, end excluded')).toBe('2018-01-01 to 2018-02-01')
  expect(fact(scope, 'Requested grain')).toBe('week')
  expect(scope.raw![1]).toBe('GET /api/v1/summary?start_date=2018-01-01&end_date=2018-02-01  (pending)')
  expect(scope.raw![3]).toMatch(/\(not sent, waits for the overview\)$/)
  expect(items).toEqual({}) // no figure is offered for an unanswered scope
})

test('a failed overview names the failure, offers no figures and never claims the requests answered', async () => {
  const { input } = await answered()
  const error = new ApiError(503, 'DATA_UNAVAILABLE', 'down', 'r-9')
  const { scope, items } = overviewEvidence({ ...input, overview: { error }, categories: {} })
  expect(scope.summary).toMatch(/failed \(DATA_UNAVAILABLE\)\. No figures are shown/)
  expect(fact(scope, 'Status')).toBe('Failed, DATA_UNAVAILABLE, request r-9')
  // The overview's three requests load together and the error does not name one, so no line is blamed.
  expect(scope.raw![0]).toBe('GET /api/v1/dataset  (outcome unknown, the overview load failed)')
  expect(scope.raw!.some((r) => r.includes('r-9'))).toBe(false)
  expect(scope.raw!.some((r) => r.includes('answered'))).toBe(false)
  expect(items).toEqual({})
})

test('a category page change keeps metrics, drops the old page rows and marks the new page request pending or failed', async () => {
  const { input } = await answered()
  const pending = overviewEvidence({ ...input, categories: {}, requested: { ...input.requested, page: 2 } })
  expect(pending.items['metric:gmv_brl']).toBeDefined()
  expect(Object.keys(pending.items).some((k) => k.startsWith('category:'))).toBe(false)
  expect(pending.scope.raw![3]).toMatch(/&page=2&page_size=10 {2}\(pending\)$/)

  const failed = overviewEvidence({ ...input, categories: { error: new ApiError(500, 'INTERNAL_ERROR', 'boom') }, requested: { ...input.requested, page: 2 } })
  expect(failed.scope.raw![3]).toMatch(/&page=2&page_size=10 {2}\(failed, INTERNAL_ERROR\)$/)
  expect(failed.scope.raw![1]).toMatch(/\(answered\)$/)
})

test('after a snapshot change the old version is only ever shown as last known', async () => {
  const { ov, input } = await answered()
  const old = { ...ov.dataset, dataset_version: 'old-snapshot' }
  const recovering = overviewEvidence({ ...input, known: old, overview: {}, categories: {} })
  expect(fact(recovering.scope, 'Last known dataset version')).toBe('old-snapshot')
  expect(fact(recovering.scope, 'Dataset version')).toBeUndefined()

  const next = { ...ov, dataset: { ...ov.dataset, dataset_version: 'new-snapshot' } }
  const settled = overviewEvidence({ ...input, known: next.dataset, overview: { data: next }, categories: {} })
  expect(fact(settled.scope, 'Dataset version')).toBe('new-snapshot')
  expect(fact(settled.items['metric:gmv_brl'], 'Dataset version')).toBe('new-snapshot')
})

test('in the app, a pending range change shows last-known evidence, then verified evidence once answered', async () => {
  const user = userEvent.setup()
  const base = createMockApi(undefined, { latency: 0 })
  const gate = { hold: Promise.resolve(), release: () => {} }
  const held: AnalyticsApi = { ...base, getSummary: async (r, s): Promise<Summary> => { await gate.hold; return base.getSummary(r, s) } }
  const lab = validatedLab(createMockLabApi(undefined, { latency: 0 }))
  render(<App api={validated(held)} lab={lab} mode="mock" />)
  await screen.findByText('Home furnishings')
  gate.hold = new Promise((r) => { gate.release = r })
  await user.click(screen.getByRole('radio', { name: 'Week' }))
  await user.click(screen.getByRole('button', { name: 'Show evidence panel' }))
  const panel = screen.getByRole('dialog', { name: 'Evidence' })
  expect(panel).toHaveTextContent('Last known dataset version')
  expect(panel).toHaveTextContent(/grain=week \(pending\)/)
  gate.release()
  await waitFor(() => expect(within(panel).queryByText('Last known dataset version')).not.toBeInTheDocument())
  expect(panel).toHaveTextContent(/grain=week \(answered\)/)
})
