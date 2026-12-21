import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import App from './App'
import { ApiError } from './api/errors'
import { validatedLab } from './api/lab-validate'
import { createMockApi } from './mock/api'
import { createMockLabApi, type LabScenario } from './mock/lab'
import type { LabTransport } from './api/lab-types'
import { readFileSync } from 'node:fs'
import { belowTarget } from './components/Lab'
import { ChartSkeleton } from './components/ui'

const mount = (t: LabTransport, mode: 'mock' | 'real' = 'mock') => render(<App api={createMockApi(undefined, { latency: 0 })} lab={validatedLab(t)} mode={mode} />)
const mock = (s?: LabScenario) => createMockLabApi(s, { latency: 0 })
const board = () => screen.findByRole('table', { name: /Pooled metrics by model/ })
const chart = () => screen.findByRole('slider', { name: /forecast chart/ })
/** Supporting analysis is collapsed; its content mounts when the section opens. */
const open = async (user: ReturnType<typeof userEvent.setup>, title: string) => user.click(await screen.findByText(title, { selector: 'summary span' }))

beforeEach(() => { window.location.hash = '#forecasting' })
afterEach(() => { window.location.hash = '' })

test('navigates to the Lab and back without losing the Overview', async () => {
  const user = userEvent.setup()
  window.location.hash = ''
  mount(mock())
  await screen.findByRole('heading', { name: 'Executive overview' })
  await user.click(screen.getByRole('link', { name: /Forecasting Lab/ }))
  expect(await screen.findByRole('heading', { name: 'Forecasting Lab' })).toBeInTheDocument()
  expect(screen.getByRole('link', { name: /Forecasting Lab/ })).toHaveAttribute('aria-current', 'page')
  await user.click(screen.getByRole('link', { name: /^Executive overview/ }))
  expect(await screen.findByRole('heading', { name: 'Executive overview' })).toBeInTheDocument()
  await screen.findByText('Home furnishings')
})

test('shows run identity in the scope bar, historical-only warnings and a labelled synthetic fixture', async () => {
  const user = userEvent.setup()
  mount(mock())
  const b = await board()
  expect(screen.getByText('Synthetic fixture, stand-in forecasts')).toBeInTheDocument()
  expect(screen.getByText(/a1a1a1a1…a1a1a1/)).toHaveAttribute('title', 'a1'.repeat(32))
  expect(screen.getAllByText('synthetic-lab-v1').length).toBeGreaterThan(0)
  expect(screen.getByText('DP-04B V2')).toBeInTheDocument()
  expect(within(b).getAllByRole('row')).toHaveLength(8) // header + seven models
  await open(user, 'Run details')
  expect(screen.getByRole('heading', { name: 'Experiment identity' })).toBeInTheDocument()
  expect(screen.getAllByText('a1'.repeat(32)).length).toBeGreaterThan(0)
})
test('selecting a model and a split changes the folds and never shows the previous selection', async () => {
  const user = userEvent.setup()
  mount(mock())
  await user.click(within(await board()).getByRole('button', { name: /^\d+\s*Mean of 4 weeks/ }))
  expect(await screen.findByRole('table', { name: 'Mean of 4 weeks validation weekly data' })).toBeInTheDocument()
  expect(screen.getByRole('combobox', { name: 'Model' })).toHaveValue('mean4')
  await user.click(screen.getByRole('radio', { name: 'Exploratory tail' }))
  expect(await screen.findByRole('table', { name: 'Mean of 4 weeks exploratory tail weekly data' })).toBeInTheDocument()
  expect(screen.getByRole('heading', { name: 'Exploratory tail results' })).toBeInTheDocument()
  await open(user, 'Fold results')
  expect(await screen.findByRole('table', { name: /Mean of 4 weeks folds on the exploratory tail/ })).toBeInTheDocument()
})
test('an unavailable artifact shows the unavailable state with retry, and no data', async () => {
  const user = userEvent.setup()
  let down = true
  const base = mock()
  mount({ ...base, getComparison: (s) => (down ? Promise.reject(new ApiError(503, 'DATA_UNAVAILABLE', 'down', 'rid-lab')) : base.getComparison(s)) })
  expect(await screen.findByText('Forecasting Lab is unavailable')).toBeInTheDocument()
  expect(screen.getByText(/rid-lab/)).toBeInTheDocument()
  expect(screen.queryByRole('table')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Run evidence' })).not.toBeInTheDocument()
  down = false
  await user.click(screen.getByRole('button', { name: 'Try again' }))
  await board()
})

test('a real-mode failure never falls back to synthetic data', async () => {
  mount(createMockLabApi('error', { latency: 0 }), 'real')
  expect(await screen.findByText('Something went wrong')).toBeInTheDocument()
  expect(screen.queryByText(/Synthetic fixture/)).not.toBeInTheDocument()
  expect(screen.queryByRole('table')).not.toBeInTheDocument()
})

test('a malformed response is a readable error, not partial data', async () => {
  const base = mock()
  mount({ ...base, getComparison: async (s) => { const c = (await base.getComparison(s)) as { identity: { selected: string } }; c.identity.selected = 'bogus'; return c } })
  expect(await screen.findByText('Unexpected Forecasting Lab data')).toBeInTheDocument()
  expect(screen.queryByRole('table')).not.toBeInTheDocument()
})

test('a failing backtest keeps the matrix and offers retry for the folds only', async () => {
  const user = userEvent.setup()
  const base = mock()
  let fail = false
  mount({ ...base, getBacktest: (r, m, s, sig) => (fail && m === 'ses' ? Promise.reject(new ApiError(500, 'INTERNAL_ERROR', 'Nope.', 'rid-9')) : base.getBacktest(r, m, s, sig)) })
  await chart()
  fail = true
  await user.click(within(await board()).getByRole('button', { name: /^\d+\s*Simple exp\. smoothing/ }))
  expect(await screen.findByText(/rid-9/)).toBeInTheDocument()
  expect(screen.getByRole('table', { name: /Pooled metrics/ })).toBeInTheDocument()
  expect(screen.queryByRole('slider')).not.toBeInTheDocument() // no chart of another model stands in
  fail = false
  await user.click(screen.getByRole('button', { name: 'Try again' }))
  expect(await screen.findByRole('table', { name: 'Simple exp. smoothing validation weekly data' })).toBeInTheDocument()
})
test('keeps every warning named on screen, the full text one click away, and labels validation and tail distinctly', async () => {
  const user = userEvent.setup()
  mount(mock())
  await board()
  const notice = screen.getByRole('region', { name: 'Historical-only notice' })
  expect(within(notice).getByText('Historical evaluation only')).toBeVisible()
  expect(within(notice).getByText('Known tail never selects a model')).toBeVisible()
  expect(within(notice).getByText('Few calibration folds')).toBeVisible()
  const items = within(notice).getAllByRole('listitem')
  expect(items).toHaveLength(3) // synthetic carries the base warnings only
  expect(items[0]).not.toBeVisible()
  await user.click(within(notice).getByText('Historical evaluation only'))
  expect(items[0]).toBeVisible()
  expect(items[0]).toHaveTextContent(/backtests on past weeks, not forecasts of future orders/)
  expect(screen.getByText('Validation folds, used for selection')).toBeInTheDocument()
  await user.click(screen.getByRole('radio', { name: 'Exploratory tail' }))
  expect(await screen.findByText('Exploratory tail, never selects a model')).toBeInTheDocument()
  expect(within(notice).getByText(/known, already observed period/, { selector: 'p span' })).toBeVisible()
})
test('the real-run warnings describe coverage, volume and undercoverage, and show every short label', async () => {
  const api = validatedLab(mock())
  const { WARNINGS } = await import('./lib/labText')
  expect(WARNINGS.coverage_shift).toMatch(/dataset coverage and order volume/)
  expect(WARNINGS.undercoverage).toMatch(/below the 80% target/)
  render(<App api={createMockApi(undefined, { latency: 0 })} mode="real" lab={{ ...api, getComparison: async (s) => { const c = await api.getComparison(s); c.identity.warnings.push('coverage_shift', 'undercoverage'); return c } }} />)
  const notice = await screen.findByRole('region', { name: 'Historical-only notice' })
  expect(within(notice).getByText('80% intervals undercovered')).toBeVisible()
  expect(within(notice).getByText('Coverage and volume shift')).toBeVisible()
  expect(within(notice).getAllByRole('listitem')).toHaveLength(5)
  expect(screen.getByText('DataPilot API')).toBeInTheDocument() // live provenance, not the mock stroke
  expect(screen.queryByText('Mock API')).not.toBeInTheDocument()
})
test('the model readout shows denominators and honest coverage against the 80% target', async () => {
  mount(mock())
  await board()
  expect(screen.getByText(/target weeks \(6 folds of 8\)/)).toHaveTextContent('48 target weeks')
  expect(screen.getByText(/weeks inside, target 80%/)).toBeInTheDocument()
  expect(screen.getByText(/Not evidence of future accuracy/)).toBeInTheDocument()
})

test('undercoverage is stated in words beside the meter, with its denominator', async () => {
  const api = validatedLab(mock())
  // The synthetic fixture meets the target, and the validator rejects edited payloads, so lower the winner after validation.
  render(<App api={createMockApi(undefined, { latency: 0 })} mode="mock" lab={{ ...api, getComparison: async (s) => { const c = await api.getComparison(s); Object.assign(c.validation.models[0].pooled, { coverage: 0.625, interval_n: 40 }); return c } }} />)
  await board()
  expect(screen.getByText('25 of 40 weeks inside, target 80%')).toBeInTheDocument()
  expect(screen.getAllByText('62.5%').length).toBeGreaterThan(0)
  expect(screen.getByText('25 of 40 weeks inside, target 80%').parentElement).toHaveTextContent('Below 80% target')
})
test('a fold is highlighted, not filtered: every fold stays plotted, and the choice is announced and kept in the URL', async () => {
  const user = userEvent.setup()
  mount(mock())
  const slider = await chart()
  expect(document.getElementById(slider.getAttribute('aria-describedby')!)).toHaveTextContent(/48 predicted target weeks in 6 folds, 16 with an 80% interval/)
  const table = () => screen.getByRole('table', { name: /weekly data/ })
  expect(within(table()).getAllByRole('row')).toHaveLength(1 + 48)
  await user.click(screen.getByRole('button', { name: /^Fold 1,/ }))
  expect(screen.getByRole('button', { name: /^Fold 1,/ })).toHaveAttribute('aria-pressed', 'true')
  expect(within(table()).getAllByRole('row')).toHaveLength(1 + 48) // the other folds stay in view
  expect(within(table()).getAllByText('none').length).toBe(2 * 32) // folds 1 to 4 have no band yet
  expect(screen.getByText(/Fold 1\.$/)).toBeInTheDocument() // live region
  expect(screen.getByText(/Fold 1 selected/)).toBeInTheDocument()
  await waitFor(() => expect(window.location.hash).toBe('#forecasting?fold=1'))
  await user.click(screen.getByRole('button', { name: 'Clear fold 1' }))
  expect(screen.getByRole('button', { name: 'All folds' })).toHaveAttribute('aria-pressed', 'true')
  await waitFor(() => expect(window.location.hash).toBe('#forecasting'))
})
test('changing model keeps the fold and lead, because cutoffs are shared, and never shows the previous model chart', async () => {
  const user = userEvent.setup()
  mount(mock())
  await chart()
  await user.click(screen.getByRole('button', { name: /^Fold 3,/ }))
  await user.selectOptions(screen.getByRole('combobox', { name: 'Model' }), 'arima')
  await waitFor(() => expect(screen.queryByRole('table', { name: /LightGBM validation weekly/ })).not.toBeInTheDocument())
  await screen.findByRole('table', { name: /ARIMA\(1,1,0\) validation weekly data/ })
  expect(screen.getByRole('button', { name: /^Fold 3,/ })).toHaveAttribute('aria-pressed', 'true')
  await user.click(screen.getByRole('radio', { name: 'Exploratory tail' }))
  await screen.findByRole('table', { name: /ARIMA\(1,1,0\) exploratory tail weekly data/ })
  expect(screen.getByRole('button', { name: 'All folds' })).toHaveAttribute('aria-pressed', 'true') // folds belong to a split
})
test('stale responses: the slow earlier model never replaces the chart of the newest one', async () => {
  const user = userEvent.setup()
  const base = mock()
  let release!: () => void
  const slow = new Promise<void>((r) => { release = r })
  mount({ ...base, getBacktest: async (r, m, s, sig) => { if (m === 'holt') await slow; return base.getBacktest(r, m, s, sig) } })
  await chart()
  await user.selectOptions(screen.getByRole('combobox', { name: 'Model' }), 'holt')
  await user.selectOptions(screen.getByRole('combobox', { name: 'Model' }), 'mean4')
  await screen.findByRole('table', { name: /Mean of 4 weeks validation weekly data/ })
  release()
  await new Promise((r) => setTimeout(r, 20))
  expect(screen.queryByRole('table', { name: /Damped Holt validation weekly data/ })).not.toBeInTheDocument()
})

test('history diagnostics report zero weeks, edges and the tail comparison without asserting a cause', async () => {
  const user = userEvent.setup()
  mount(mock())
  await board()
  await open(user, 'Order volume and the tail')
  expect(screen.getByText('Weeks evaluated').closest('div')).toHaveTextContent('82')
  expect(screen.getByText('Zero-order weeks').closest('div')).toHaveTextContent('0')
  expect(screen.getByText('Excluded edge orders')).toBeInTheDocument()
  expect(screen.getAllByText(/does not establish why/).length).toBeGreaterThan(0)
  expect(screen.queryByText(/because|caused by|due to/i)).not.toBeInTheDocument()
})
test('runtime is described as offline benchmark time, never API latency', async () => {
  const user = userEvent.setup()
  mount(mock())
  await board()
  expect(screen.getByText('Offline wall time, not API latency')).toBeInTheDocument()
  await open(user, 'Benchmark runtime')
  expect((await screen.findAllByText(/says nothing about how fast the API responds/)).length).toBeGreaterThan(0)
  expect(await screen.findByRole('table', { name: /Benchmark time by stage in milliseconds/ })).toBeInTheDocument()
})
test('leave-one-fold-out is labelled as reading only and shows each winner', async () => {
  const user = userEvent.setup()
  mount(mock())
  await board()
  await open(user, 'Does the winner hold up?')
  expect(await screen.findByText(/the primary selection uses all validation folds/)).toBeInTheDocument()
  expect(await screen.findByRole('list', { name: 'Winner after each omission' })).toBeInTheDocument()
})
test('the inspector lists provenance, protocol, inner scores and filters package versions', async () => {
  const user = userEvent.setup()
  mount(mock())
  await chart()
  await open(user, 'Run details')
  await user.click(screen.getByText('Protocol'))
  expect(screen.getByText('pooled validation MAE, ties in listed order')).toBeVisible()
  await user.click(screen.getByText('Provenance'))
  expect(screen.getByText('f5568540a53ad2fa85b0ca0005f3ff15a6759243')).toBeInTheDocument()
  await user.click(screen.getByText('Package versions'))
  await user.type(screen.getByRole('searchbox'), 'zzz')
  expect(screen.getByText('No package matches that filter.')).toBeInTheDocument()
  expect(screen.getByRole('table', { name: /Per-fold training, configuration, inner scores and timing/ })).toBeInTheDocument()
})

test('every fold is a keyboard-reachable button aligned with its scored weeks', async () => {
  const user = userEvent.setup()
  mount(mock())
  await chart()
  const group = screen.getByRole('group', { name: 'Fold to show' })
  const buttons = within(group).getAllByRole('button')
  expect(buttons).toHaveLength(1 + 6) // All folds + six mock folds
  expect(group).not.toHaveClass('overflow-x-auto')
  buttons[0].focus()
  for (let i = 0; i < 6; i++) await user.tab()
  expect(buttons[6]).toHaveFocus() // the last fold is reachable by Tab alone
  await user.keyboard('{Enter}')
  expect(buttons[6]).toHaveAttribute('aria-pressed', 'true')
  expect(buttons[6]).toHaveAccessibleName(/^Fold 6, cutoff .+, 66 training weeks$/)
  expect(buttons[1]).toHaveAccessibleName(/no 80% interval yet$/)
  expect(screen.getByText(/Fold 6\.$/)).toBeInTheDocument()
})
test('coverage below the 80% target is marked in words, with denominators and null semantics kept', async () => {
  expect([belowTarget(null), belowTarget(0.79), belowTarget(0.8), belowTarget(0.95), belowTarget(0)]).toEqual([false, true, false, false, true])
  const user = userEvent.setup()
  const api = validatedLab(mock())
  // The synthetic fixture meets the target everywhere, and the validator rightly rejects edited payloads, so lower one model after validation.
  // Coverage stays the 5th data cell: MAE, RMSE, WAPE, skill, then coverage.
  render(<App api={createMockApi(undefined, { latency: 0 })} mode="mock" lab={{ ...api, getComparison: async (s) => { const c = await api.getComparison(s); Object.assign(c.validation.models[1].pooled, { coverage: 0.5, interval_n: 4 }); return c } }} />)
  const board = await screen.findByRole('table', { name: /Pooled metrics/ })
  const check = () => {
    let flagged = 0
    for (const row of within(board).getAllByRole('row').slice(1)) {
      const cell = within(row).getAllByRole('cell')[4].textContent! // MAE, RMSE, WAPE, skill, then coverage
      const value = /^(\d+(?:\.\d)?)%/.exec(cell)
      if (value) {
        expect(cell).toMatch(/\(\d+\)/) // denominator stays next to the percentage
        expect(cell.includes('Below 80% target')).toBe(Number(value[1]) < 80)
        if (Number(value[1]) < 80) flagged++
      } else {
        expect(cell).toBe('Unavailable') // no bands: never flagged, never a percentage
      }
    }
    return flagged
  }
  expect(check()).toBeGreaterThan(0)
  expect(board.querySelector('caption')).toHaveTextContent(/below the 80% target is marked in words/)
  await user.click(screen.getByRole('radio', { name: 'Exploratory tail' }))
  await screen.findByRole('heading', { name: 'Exploratory tail results' })
  check()
})

test('the volume legend names every phase and the tail is not shaded with the danger colour', async () => {
  const user = userEvent.setup()
  mount(mock())
  await board()
  await open(user, 'Order volume and the tail')
  const legend = (await screen.findByText('Initial training (unshaded)')).closest('ul')!
  expect(within(legend).getAllByRole('listitem').map((l) => l.textContent)).toEqual(['Weekly orders', 'Initial training (unshaded)', 'Validation weeks', 'Exploratory tail weeks (grey, never selects a model)'])
  const src = readFileSync('src/components/LabCharts.tsx', 'utf8')
  const tail = src.split('\n').find((l) => l.includes("first('exploratory_tail')} x2"))!
  expect(tail).not.toContain('--danger')
})
test('loading skeletons match the layout they stand in for', async () => {
  const { unmount } = render(<ChartSkeleton single height="h-80" />)
  expect(screen.getByRole('status', { name: 'Loading chart' }).querySelectorAll('.h-80')).toHaveLength(1) // one full-width chart, not two columns
  unmount()
  render(<ChartSkeleton />)
  expect(screen.getByRole('status', { name: 'Loading charts' }).querySelectorAll('.h-64')).toHaveLength(2)
})

test('the Lab loading state reproduces the page structure: readout beside chart, then seven matrix rows', async () => {
  const base = mock()
  mount({ ...base, getComparison: () => new Promise<never>(() => {}) })
  const page = screen.getByRole('status', { name: 'Loading Forecasting Lab' })
  expect(page.querySelectorAll('.h-52')).toHaveLength(1) // the chart
  expect(page.querySelectorAll('.h-8.w-full').length).toBeGreaterThanOrEqual(7 + 4) // matrix rows and readout figures
})
test('while folds load, the chart area holds a skeleton and the matrix is already usable', async () => {
  const base = mock()
  mount({ ...base, getBacktest: () => new Promise<never>(() => {}) })
  const folds = await screen.findByRole('status', { name: 'Loading folds' })
  expect(folds.querySelector('.h-52')).not.toBeNull()
  expect(within(await board()).getAllByRole('button', { pressed: true }).length).toBeGreaterThan(0)
})
test('sensitivity chart names every model, highlights a pinned one and never pins the selected model', async () => {
  const user = userEvent.setup()
  mount(mock())
  await board()
  await open(user, 'Does the winner hold up?')
  const group = await screen.findByRole('group', { name: 'Highlight a model for comparison' })
  expect(within(group).getByText(/\(selected\)/)).toBeInTheDocument()
  const buttons = within(group).getAllByRole('button')
  expect(buttons).toHaveLength(6)
  const naive = within(group).getByRole('button', { name: 'Naive' })
  expect(naive).toHaveAttribute('aria-pressed', 'false')
  await user.click(naive)
  expect(naive).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getByRole('img', { name: /compared with Naive/ })).toBeInTheDocument()
  await user.click(naive)
  expect(naive).toHaveAttribute('aria-pressed', 'false')
  await user.click(naive)
  await user.selectOptions(screen.getByRole('combobox', { name: 'Model' }), 'naive')
  const after = screen.getByRole('group', { name: 'Highlight a model for comparison' })
  expect(within(after).queryByRole('button', { name: 'Naive' })).not.toBeInTheDocument() // now the selected model
  expect(screen.getByRole('table', { name: 'Leave-one-fold-out MAE by model' })).toBeInTheDocument()
})
