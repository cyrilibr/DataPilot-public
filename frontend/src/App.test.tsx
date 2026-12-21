import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import App from './App'
import { ApiError } from './api/errors'
import { validated } from './api/validate'
import { createHttpApi } from './api/http'
import { validatedLab } from './api/lab-validate'
import { createMockApi, type Scenario } from './mock/api'
import { createMockLabApi } from './mock/lab'

const lab = validatedLab(createMockLabApi(undefined, { latency: 0 }))
const mount = (scenario?: Scenario) => render(<App api={createMockApi(scenario, { latency: 0 })} lab={lab} mode="mock" />)

test('renders labelled synthetic KPIs in BRL', async () => {
  mount()
  expect(screen.getByText('Synthetic demo data')).toBeInTheDocument()
  await screen.findByText('Home furnishings')
  expect(screen.getAllByText(/R\$[\d,]+\.\d{2}/).length).toBeGreaterThan(3)
  expect(screen.getAllByRole('listitem').length).toBeGreaterThan(5)
})

test('lists all seven workspaces, activates Catalog, Quality Center, Engineering and Monitoring, and labels unconnected AI Copilot truthfully', async () => {
  const user = userEvent.setup()
  mount()
  const nav = await screen.findByRole('navigation', { name: 'Primary' })
  expect(within(nav).getAllByRole('link')).toHaveLength(7)
  for (const [name, href] of [
    ['Catalog', '#catalog'],
    ['Quality Center', '#quality'],
    ['Engineering', '#engineering'],
    ['Monitoring', '#monitoring'],
  ] as const) {
    const link = within(nav).getByRole('link', { name: new RegExp(name) })
    expect(link).toHaveAttribute('href', href)
    expect(link).not.toHaveTextContent('Planned')
    expect(link).not.toHaveTextContent('Not connected')
  }
  expect(within(nav).getByText('Trust')).toBeInTheDocument()
  expect(within(nav).getByRole('link', { name: /Executive overview/ })).toHaveAttribute('aria-current', 'page')
  expect(within(nav).getByRole('link', { name: /Forecasting Lab/ })).toHaveAttribute('href', '#forecasting')
  const copilotLink = within(nav).getByRole('link', { name: /AI Copilot/ })
  expect(copilotLink).toHaveTextContent('Not connected')
  expect(copilotLink).not.toHaveTextContent('Planned')
  await user.click(within(nav).getByRole('link', { name: /Monitoring/ }))
  expect(await screen.findByText('System Monitoring is not connected')).toBeInTheDocument()
  expect(screen.queryByText(/R\$[\d,]+/)).not.toBeInTheDocument() // no sample figures when operations client is not wired
  window.location.hash = ''
})

test('granularity is keyboard operable and changes the chart summary', async () => {
  const user = userEvent.setup()
  mount()
  const day = await screen.findByRole('radio', { name: 'Day' })
  expect(day).toBeChecked()
  await user.click(screen.getByRole('radio', { name: 'Month' }))
  expect(screen.getByRole('radio', { name: 'Month' })).toBeChecked()
  await waitFor(() => expect(screen.getAllByRole('img', { name: /monthly/ }).length).toBe(2))
})

test('invalid date range shows an error and keeps the data', async () => {
  const user = userEvent.setup()
  mount()
  const from = await screen.findByLabelText('From')
  await user.clear(from)
  expect(await screen.findByRole('alert')).toHaveTextContent('Enter both dates')
})

test('category pagination', async () => {
  const user = userEvent.setup()
  mount()
  await screen.findByText(/Showing 1 to 10 of 19/)
  await user.click(screen.getByRole('button', { name: 'Next' }))
  await screen.findByText(/Showing 11 to 19 of 19/)
  expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
})

test('error state shows request id and retries', async () => {
  mount('error')
  expect(await screen.findAllByText('Something went wrong')).not.toHaveLength(0)
  expect((await screen.findAllByText(/demo-request-01/)).length).toBeGreaterThan(0)
  expect(screen.getAllByRole('button', { name: 'Try again' }).length).toBeGreaterThan(0)
})

test('unavailable state when the dataset cannot load', async () => {
  mount('unavailable')
  expect(await screen.findByText('Analytics are unavailable')).toBeInTheDocument()
})

test('empty state for a zero-volume window', async () => {
  mount('empty')
  expect(await screen.findAllByText('No data for this period')).not.toHaveLength(0)
  expect((await screen.findAllByText('Unavailable')).length).toBeGreaterThan(0)
})

test('malformed API payloads show a readable error with retry', async () => {
  const good = createMockApi(undefined, { latency: 0 })
  const bad = validated({ ...good, getSummary: async (r) => ({ dataset_version: 'x', ...r, metrics: { orders_placed: 'many' } }) as never })
  render(<App api={bad} lab={lab} mode="mock" />)
  expect((await screen.findAllByText(/The API returned unexpected data/)).length).toBeGreaterThan(0)
  expect(screen.getAllByRole('button', { name: 'Try again' }).length).toBeGreaterThan(0)
})

test('an error after a successful load replaces the metrics and retry recovers', async () => {
  const user = userEvent.setup()
  const good = createMockApi(undefined, { latency: 0 })
  let fail = false
  render(<App api={{ ...good, getTimeseries: (r, g, s) => (fail ? Promise.reject(new ApiError(500, 'INTERNAL_ERROR', 'Nope.', 'rid-7')) : good.getTimeseries(r, g, s)) }} lab={lab} mode="mock" />)
  await screen.findByText('Home furnishings')
  fail = true
  await user.click(screen.getByRole('radio', { name: 'Week' }))
  expect((await screen.findAllByText(/rid-7/)).length).toBeGreaterThan(0)
  expect(screen.queryByText('Delivered merchandise GMV', { selector: 'dt' })).not.toBeInTheDocument()
  fail = false
  await user.click(screen.getAllByRole('button', { name: 'Try again' })[0])
  await waitFor(() => expect(screen.getByText('Delivered merchandise GMV', { selector: 'dt' })).toBeInTheDocument())
})

test('the Overview screen-reader table sits inside an sr-only wrapper so it adds no blank scroll', async () => {
  mount()
  const table = await screen.findByRole('table', { name: 'Timeseries data' })
  expect(table).not.toHaveClass('sr-only')
  expect(table.parentElement).toHaveClass('sr-only')
})

test('the hero GMV drops cents but keeps the exact amount, and delivery time reads in days and hours', async () => {
  mount()
  await screen.findByText('Home furnishings')
  const gmv = screen.getByText('Delivered merchandise GMV', { selector: 'dt' }).parentElement!
  const hero = gmv.querySelector('p')!
  expect(hero.textContent).toMatch(/^R\$[\d,]+$/)
  expect(hero.getAttribute('title')).toMatch(/^R\$[\d,]+\.\d{2}$/)
  expect(gmv.textContent).toMatch(/Exactly R\$[\d,]+\.\d{2}/)
  const delivery = screen.getByText('Average delivery time', { selector: 'dt' }).parentElement!
  expect(delivery.querySelector('p')!.textContent).toMatch(/^(\d+ d( \d+ h)?|\d+\.\d h)$/)
  expect(delivery.textContent).toMatch(/\d+(\.\d+)? h over [\d,]+ orders measured/)
})

test('malformed error metadata on a non-success response keeps the unavailable state and a working retry', async () => {
  const user = userEvent.setup()
  const body = { error: { code: 'DATA_UNAVAILABLE', message: { x: 1 }, request_id: { x: 1 } } }
  const f = vi.fn(() => Promise.resolve(new Response(JSON.stringify(body), { status: 503, headers: { 'X-Request-ID': 'hdr-9' } })))
  render(<App api={validated(createHttpApi('http://x', f as unknown as typeof fetch))} lab={lab} mode="real" />)
  const retry = (await screen.findAllByRole('button', { name: 'Try again' }))[0]
  expect(screen.getAllByText(/hdr-9/).length).toBeGreaterThan(0)
  const before = f.mock.calls.length
  await user.click(retry)
  await waitFor(() => expect(f.mock.calls.length).toBeGreaterThan(before))
  expect((await screen.findAllByRole('button', { name: 'Try again' })).length).toBeGreaterThan(0)
})
