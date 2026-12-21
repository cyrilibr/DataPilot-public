import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import App from './App'
import { routeFromHash } from './components/Shell'
import { validatedLab } from './api/lab-validate'
import { createMockApi } from './mock/api'
import { createMockLabApi } from './mock/lab'

const lab = validatedLab(createMockLabApi(undefined, { latency: 0 }))
const mount = () => render(<App api={createMockApi(undefined, { latency: 0 })} lab={lab} mode="mock" />)
const menu = () => document.querySelector<HTMLDialogElement>('dialog[aria-label="Command menu"]')!
afterEach(() => { window.location.hash = ''; vi.restoreAllMocks() })
// jsdom's own matchMedia evaluates against a 1024 px window: the lg sidebar applies and the evidence panel is a sheet.
// Phone tests match no query, so the drawer exists.
const phone = () => vi.spyOn(window, 'matchMedia').mockImplementation((q) => ({ matches: false, media: q, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }))

test('Ctrl+K opens the command menu, filters, and Enter goes to the chosen workspace', async () => {
  const user = userEvent.setup()
  mount()
  await screen.findByText('Home furnishings')
  await user.keyboard('{Control>}k{/Control}')
  expect(menu()).toHaveAttribute('open')
  const input = within(menu()).getByRole('combobox', { name: 'Search commands and workspaces' })
  expect(input).toHaveFocus()
  await user.type(input, 'forecast')
  const options = within(menu()).getAllByRole('option')
  expect(options).toHaveLength(1)
  expect(input).toHaveAttribute('aria-activedescendant', options[0].id)
  await user.keyboard('{Enter}')
  expect(await screen.findByRole('heading', { level: 1, name: 'Forecasting Lab' })).toBeInTheDocument()
  expect(menu()).not.toHaveAttribute('open')
})

test('arrow keys move the active command, and Escape closes the menu and returns focus to its trigger', async () => {
  const user = userEvent.setup()
  mount()
  const trigger = await screen.findByRole('button', { name: 'Search or jump to a workspace' })
  expect(trigger).toHaveAttribute('aria-keyshortcuts')
  await user.click(trigger)
  const input = within(menu()).getByRole('combobox')
  const [first, second] = within(menu()).getAllByRole('option')
  expect(first).toHaveAttribute('aria-selected', 'true')
  await user.keyboard('{ArrowDown}')
  expect(second).toHaveAttribute('aria-selected', 'true')
  expect(input).toHaveAttribute('aria-activedescendant', second.id)
  await user.keyboard('{ArrowUp}{ArrowUp}')
  expect(within(menu()).getAllByRole('option').at(-1)).toHaveAttribute('aria-selected', 'true') // wraps around
  await user.keyboard('{Escape}')
  expect(menu()).not.toHaveAttribute('open')
  expect(trigger).toHaveFocus()
})

test('the command menu says when nothing matches and labels unconnected AI Copilot truthfully instead of Planned', async () => {
  const user = userEvent.setup()
  mount()
  await user.click(await screen.findByRole('button', { name: 'Search or jump to a workspace' }))
  expect(within(menu()).getByRole('option', { name: /AI Copilot/ })).toHaveTextContent('Not connected')
  expect(within(menu()).getByRole('option', { name: /AI Copilot/ })).not.toHaveTextContent('Planned')
  expect(within(menu()).getByRole('option', { name: /System Monitoring/ })).not.toHaveTextContent('Planned')
  expect(within(menu()).getByRole('option', { name: /Data Engineering Studio/ })).not.toHaveTextContent('Planned')
  await user.type(within(menu()).getByRole('combobox'), 'zzz')
  expect(within(menu()).getByRole('status')).toHaveTextContent('No command matches “zzz”.')
})

test('selecting a KPI plots it without opening evidence, and the panel then explains the plotted figure', async () => {
  const user = userEvent.setup()
  mount()
  await screen.findByText('Home furnishings')
  const gmv = screen.getByRole('button', { name: /^Delivered merchandise GMV: plot/ })
  expect(gmv).toHaveAttribute('aria-pressed', 'true')
  await user.click(screen.getByRole('button', { name: /^Cancellation rate: plot/ }))
  expect(gmv).toHaveAttribute('aria-pressed', 'false')
  await waitFor(() => expect(screen.getByRole('img', { name: /cancellation rate/ })).toBeInTheDocument())
  expect(screen.queryByRole('dialog', { name: 'Evidence' })).not.toBeInTheDocument() // plotting never covers the chart

  // At jsdom's 1024 px the panel opens as the narrow-screen modal sheet and takes focus.
  const toggle = screen.getByRole('button', { name: 'Show evidence panel' })
  await user.click(toggle)
  const panel = screen.getByRole('dialog', { name: 'Evidence' })
  expect(within(panel).getByRole('heading', { name: 'Cancellation rate' })).toHaveFocus()
  expect(panel).toHaveTextContent(/100 × canceled orders ÷ orders placed/)
  expect(panel).toHaveTextContent(/Denominator: orders placed/)
  expect(panel).toHaveTextContent('Synthetic data from the built-in mock API')
  expect(panel).toHaveTextContent(/GET \/api\/v1\/summary\?start_date=\d{4}-\d\d-\d\d&end_date=/)

  await user.keyboard('{Escape}')
  expect(screen.queryByRole('dialog', { name: 'Evidence' })).not.toBeInTheDocument()
  expect(toggle).toHaveFocus()
})

test('the plotted figure and the inspected object carry different marks', async () => {
  const user = userEvent.setup()
  mount()
  await screen.findByText('Home furnishings')
  const band = screen.getByRole('region', { name: 'Key metrics' })
  expect(band).toHaveTextContent('Plotted')
  await user.click(screen.getByRole('button', { name: 'Home furnishings: show evidence' }))
  expect(screen.getByRole('button', { name: 'Home furnishings: show evidence' })).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getByRole('button', { name: /^Delivered merchandise GMV: plot/ })).toHaveAttribute('aria-pressed', 'true') // still plotted
  await user.keyboard('{Escape}')
  expect(screen.getByRole('button', { name: 'Home furnishings: show evidence' })).toHaveAttribute('aria-pressed', 'false') // no inspection mark once closed
})

test('Escape in the command menu closes only the menu, above the evidence sheet or the phone drawer', async () => {
  const user = userEvent.setup()
  phone()
  mount()
  await screen.findByText('Home furnishings')
  await user.click(screen.getByRole('button', { name: 'Home furnishings: show evidence' }))
  const heading = within(screen.getByRole('dialog', { name: 'Evidence' })).getByRole('heading', { name: 'Home furnishings' })
  await user.keyboard('{Control>}k{/Control}')
  expect(menu()).toHaveAttribute('open')
  await user.keyboard('{Escape}')
  expect(menu()).not.toHaveAttribute('open')
  expect(screen.getByRole('dialog', { name: 'Evidence' })).toBeInTheDocument()
  expect(heading).toHaveFocus()
  await user.keyboard('{Escape}')
  expect(screen.queryByRole('dialog', { name: 'Evidence' })).not.toBeInTheDocument()

  const open = screen.getByRole('button', { name: 'Open menu' })
  await user.click(open)
  expect(open).toHaveAttribute('aria-expanded', 'true')
  await user.keyboard('{Control>}k{/Control}')
  await user.keyboard('{Escape}')
  expect(open).toHaveAttribute('aria-expanded', 'true')
  await user.keyboard('{Escape}')
  expect(open).toHaveAttribute('aria-expanded', 'false')
  expect(open).toHaveFocus()
})

test('showing evidence from the command menu closes the drawer, so only one layer is open', async () => {
  const user = userEvent.setup()
  phone()
  mount()
  await screen.findByText('Home furnishings')
  const open = screen.getByRole('button', { name: 'Open menu' })
  await user.click(open)
  await user.keyboard('{Control>}k{/Control}')
  await user.type(within(menu()).getByRole('combobox'), 'evidence')
  await user.keyboard('{Enter}')
  expect(menu()).not.toHaveAttribute('open')
  expect(open).toHaveAttribute('aria-expanded', 'false')
  expect(within(screen.getByRole('dialog', { name: 'Evidence' })).getByRole('heading', { name: 'Executive overview' })).toHaveFocus()
})

test('Ctrl+K a second time closes the menu and returns focus', async () => {
  const user = userEvent.setup()
  mount()
  const trigger = await screen.findByRole('button', { name: 'Search or jump to a workspace' })
  await user.click(trigger)
  await user.keyboard('{Control>}k{/Control}')
  expect(menu()).not.toHaveAttribute('open')
  expect(trigger).toHaveFocus()
})

test('a category row opens its rank and inputs as evidence', async () => {
  const user = userEvent.setup()
  mount()
  await screen.findByText('Home furnishings')
  await user.click(screen.getByRole('button', { name: 'Home furnishings: show evidence' }))
  const panel = screen.getByRole('dialog', { name: 'Evidence' })
  expect(panel).toHaveTextContent(/Ranked \d+ of 19 categories/)
  expect(panel).toHaveTextContent(/Delivered items/)
  expect(screen.getByRole('button', { name: 'Home furnishings: show evidence' })).toHaveAttribute('aria-pressed', 'true')
})

test('the evidence toggle shows the workspace scope, and unconnected workspaces offer no evidence', async () => {
  const user = userEvent.setup()
  mount()
  await screen.findByText('Home furnishings')
  await user.click(screen.getByRole('button', { name: 'Show evidence panel' }))
  const panel = screen.getByRole('dialog', { name: 'Evidence' })
  expect(panel).toHaveTextContent('Workspace scope')
  expect(panel).toHaveTextContent(/GET \/api\/v1\/dataset/)
  await user.click(within(panel).getByRole('button', { name: 'Close evidence panel' }))
  window.location.hash = '#monitoring'
  expect(await screen.findByText('System Monitoring is not connected')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /evidence panel/ })).not.toBeInTheDocument()
})

test('on a phone the closed drawer is inert and the open one exposes all seven links', async () => {
  const user = userEvent.setup()
  phone()
  mount()
  await screen.findByText('Home furnishings')
  const sidebar = document.getElementById('sidebar')!
  expect(sidebar).toHaveAttribute('inert') // closed: no focus, no accessibility tree, and no visibility toggling
  await user.click(screen.getByRole('button', { name: 'Open menu' }))
  expect(sidebar).not.toHaveAttribute('inert')
  expect(within(screen.getByRole('navigation', { name: 'Primary' })).getAllByRole('link')).toHaveLength(7)
  await user.keyboard('{Escape}')
  expect(sidebar).toHaveAttribute('inert')
})

test('a workspace keeps its selection after ? in the hash without losing its route', () => {
  expect(routeFromHash('#forecasting?model=ses&fold=2')).toBe('forecasting')
  expect(routeFromHash('#forecasting')).toBe('forecasting')
  expect(routeFromHash('#forecastingx?model=ses')).toBe('overview')
  expect(routeFromHash('#nowhere?x=1')).toBe('overview')
})
