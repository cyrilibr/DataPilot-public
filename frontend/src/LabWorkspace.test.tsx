import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import App from './App'
import { ApiError } from './api/errors'
import type { LabApi, LabBacktest, LabTransport } from './api/lab-types'
import { validatedLab } from './api/lab-validate'
import { labEvidence } from './lib/labEvidence'
import { createMockApi } from './mock/api'
import { createMockLabApi, labFixture, MOCK_RUN_ID } from './mock/lab'

const mock = () => createMockLabApi(undefined, { latency: 0 })
const mountLab = (lab: LabApi, mode: 'mock' | 'real' = 'mock') => render(<App api={createMockApi(undefined, { latency: 0 })} lab={lab} mode={mode} />)
const mount = (t: LabTransport = mock()) => mountLab(validatedLab(t))
const board = () => screen.findByRole('table', { name: /Pooled metrics by model/ })
const chart = () => screen.findByRole('slider', { name: /forecast chart/ })
const sheet = () => screen.findByRole('dialog', { name: 'Evidence' })
const fact = (root: HTMLElement, label: string) => within(root).getByText(label, { selector: 'dt' }).nextElementSibling?.textContent

beforeEach(() => { window.location.hash = '#forecasting' })
afterEach(() => { window.location.hash = '' })

test('a matrix cell selects model and lead everywhere: matrix, chart, readout, scope chip and URL', async () => {
  const user = userEvent.setup()
  mount()
  await chart()
  const cell = within(await board()).getByRole('button', { name: /^Naive, 2 weeks ahead, MAE/ })
  await user.click(cell)
  expect(cell).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getByRole('combobox', { name: 'Model' })).toHaveValue('naive')
  expect(await screen.findByRole('table', { name: 'Naive validation weekly data' })).toBeInTheDocument()
  expect(within(screen.getByLabelText('Your selection')).getByText('2 weeks ahead')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Clear lead' })).toBeInTheDocument()
  await waitFor(() => expect(window.location.hash).toBe('#forecasting?model=naive&lead=2'))
  // A fold on top of a lead is one week: the chart reads it out and offers its evidence.
  await user.click(screen.getByRole('button', { name: /^Fold 5,/ }))
  expect(screen.getByText(/fold 5, 2 weeks ahead\)/)).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Week evidence' })).toBeInTheDocument()
  // Selecting never opened the evidence sheet over the chart.
  expect(screen.queryByRole('dialog', { name: 'Evidence' })).not.toBeInTheDocument()
})

test('a shared link restores the selection, and a tampered link falls back without crashing', async () => {
  window.location.hash = '#forecasting?split=exploratory_tail&model=ses&lead=3&metric=wape_pct'
  const { unmount } = mount()
  expect(await screen.findByRole('table', { name: 'Simple exp. smoothing exploratory tail weekly data' })).toBeInTheDocument()
  expect(screen.getByRole('radio', { name: 'Exploratory tail' })).toBeChecked()
  expect(screen.getByRole('radio', { name: 'WAPE' })).toBeChecked()
  expect(within(await board()).getByRole('button', { name: /^Simple exp\. smoothing, 3 weeks ahead, WAPE/ })).toHaveAttribute('aria-pressed', 'true')
  unmount()
  window.location.hash = '#forecasting?model=evil&fold=99&lead=9&split=x&split=validation&metric=<b>'
  mount()
  expect(await screen.findByRole('table', { name: 'LightGBM validation weekly data' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'All folds' })).toHaveAttribute('aria-pressed', 'true')
  await waitFor(() => expect(window.location.hash).toBe('#forecasting')) // nothing invalid is written back
})

test('a fold beyond the run is dropped, a fold within it is kept', async () => {
  window.location.hash = '#forecasting?fold=7'
  const { unmount } = mount()
  await chart()
  expect(screen.getByRole('button', { name: 'All folds' })).toHaveAttribute('aria-pressed', 'true') // the mock run has six folds
  unmount()
  window.location.hash = '#forecasting?fold=6'
  mount()
  await chart()
  expect(screen.getByRole('button', { name: /^Fold 6,/ })).toHaveAttribute('aria-pressed', 'true')
})

test('run evidence names the exact run, dataset and split, and says whether the folds answered', async () => {
  const user = userEvent.setup()
  const base = mock()
  let fail = false
  mount({ ...base, getBacktest: (r, m, s, sig) => (fail ? Promise.reject(new ApiError(503, 'DATA_UNAVAILABLE', 'down', 'rid-77')) : base.getBacktest(r, m, s, sig)) })
  await chart()
  await user.click(screen.getByRole('button', { name: 'Run evidence' }))
  let panel = await sheet()
  expect(within(panel).getByRole('heading', { name: 'Forecasting Lab run' })).toBeInTheDocument()
  expect(fact(panel, 'Run ID')).toBe(MOCK_RUN_ID)
  expect(fact(panel, 'Dataset version')).toBe('synthetic-lab-v1')
  expect(fact(panel, 'Split')).toBe('Historical validation')
  expect(fact(panel, 'Folds for this model')).toBe('Loaded')
  expect(panel.querySelector('pre')).toHaveTextContent(/backtest\?run_id=a1a1.*&model=lightgbm&split=validation \(answered\)/)
  expect(within(panel).getByText(/In mock mode the browser answers them itself/)).toBeInTheDocument()
  await user.keyboard('{Escape}')
  fail = true
  await user.click(screen.getByRole('radio', { name: 'Exploratory tail' }))
  await screen.findByText(/rid-77/)
  await user.click(screen.getByRole('button', { name: 'Run evidence' }))
  panel = await sheet()
  expect(fact(panel, 'Split')).toBe('Exploratory tail')
  expect(fact(panel, 'Folds for this model')).toBe('Failed, DATA_UNAVAILABLE, request rid-77')
  expect(panel.querySelector('pre')!.textContent).not.toMatch(/backtest.*\(answered\)/)
  expect(panel.querySelector('pre')).toHaveTextContent(/split=exploratory_tail \(failed, DATA_UNAVAILABLE, request rid-77\)/)
})

test('keyboard: arrows move a week cursor, Enter selects the week and shows its evidence, Escape clears', async () => {
  const user = userEvent.setup()
  mount()
  const slider = await chart()
  slider.focus()
  await user.keyboard('{Home}')
  expect(slider).toHaveAttribute('aria-valuetext', expect.stringMatching(/Observed, not forecast in this split/)) // context weeks first
  for (let i = 0; i < 9; i++) await user.keyboard('{ArrowRight}')
  expect(slider).toHaveAttribute('aria-valuetext', expect.stringMatching(/fold 1, 2 weeks ahead\)\. No 80% band yet/))
  await user.keyboard('{Enter}')
  const panel = await sheet()
  expect(within(panel).getByText('Week, LightGBM')).toBeInTheDocument()
  expect(fact(panel, 'Fold and lead')).toBe('Fold 1, lead 2 of 8')
  expect(fact(panel, '80% interval')).toBe('None yet')
  expect(within(panel).getByText(/describes the miss; it does not explain it/)).toBeInTheDocument()
  await user.keyboard('{Escape}') // closes the sheet first; focus returns to the chart
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Evidence' })).not.toBeInTheDocument())
  expect(slider).toHaveFocus()
  await user.keyboard('{Escape}')
  expect(screen.getByRole('button', { name: 'All folds' })).toHaveAttribute('aria-pressed', 'true')
  expect(screen.queryByRole('button', { name: 'Week evidence' })).not.toBeInTheDocument()
})

test('a band far above the actuals sets the axis: no interval is cut off', async () => {
  const api = validatedLab(mock())
  mountLab({ ...api, getBacktest: async (c, m, s, sig) => { const b = await api.getBacktest(c, m, s, sig); b.folds[5].points[3].interval = { target: 0.8, lower: 0, upper: 48_123 }; return b } })
  const slider = await chart()
  const text = document.getElementById(slider.getAttribute('aria-describedby')!)!.textContent!
  const top = Number(/axis runs from 0 to ([\d,]+) orders, so no interval is cut off/.exec(text)![1].replace(/,/g, ''))
  expect(top).toBeGreaterThanOrEqual(48_123)
  expect(screen.getByText('48,123.0')).toBeInTheDocument() // the bound is listed unchanged
})

test('a run republished during the session is shown as a stale state with both runs named', async () => {
  let fx = labFixture()
  const t: LabTransport = {
    getComparison: async () => structuredClone(fx.comparison),
    getBacktest: async (rid, m, s) => { if (rid !== fx.comparison.identity.run_id) throw new ApiError(503, 'DATA_UNAVAILABLE', 'gone', 'r1'); return structuredClone(fx.backtests.find((b) => b.model === m && b.split === s)) },
  }
  const user = userEvent.setup()
  mount(t)
  await chart()
  const next = labFixture()
  next.comparison.identity.run_id = 'd4'.repeat(32)
  next.backtests.forEach((b) => { b.identity.run_id = 'd4'.repeat(32) })
  fx = next
  await user.selectOptions(screen.getByRole('combobox', { name: 'Model' }), 'holt') // asks for the old run, gets 503, re-reads
  expect(await screen.findByText('Run changed during this session.')).toBeInTheDocument()
  expect(screen.getByText(/The published run was a1a1a1a1…a1a1a1\. Every figure on this page now belongs to d4d4d4d4…d4d4d4\./)).toBeInTheDocument()
  expect(await screen.findByRole('table', { name: 'Damped Holt validation weekly data' })).toBeInTheDocument()
})

test('evidence items are built only from the matching backtest and never outlive it', () => {
  const f = labFixture()
  const cmp = f.comparison, bt = f.backtests.find((b) => b.model === 'holt' && b.split === 'validation')!
  const loaded = labEvidence({ cmp, split: 'validation', model: 'holt', backtest: { data: bt }, provenance: 'api' })
  expect(Object.keys(loaded.items).filter((k) => k.startsWith('fold:'))).toHaveLength(6)
  expect(Object.keys(loaded.items).filter((k) => k.startsWith('week:'))).toHaveLength(48)
  expect(Object.keys(loaded.items).filter((k) => k.startsWith('cell:'))).toHaveLength(7 * 8)
  expect(loaded.items['week:5:1'].facts.find((x) => x.label === 'Run')!.value).toBe('a1a1a1a1…a1a1a1')
  const pending = labEvidence({ cmp, split: 'validation', model: 'holt', backtest: {}, provenance: 'api' })
  expect(Object.keys(pending.items).some((k) => k.startsWith('fold:') || k.startsWith('week:'))).toBe(false)
  expect(pending.scope.raw![1]).toMatch(/\(pending\)$/)
  // Historical framing: a winning skill is never presented as future accuracy, and the tail change is never explained.
  const win = loaded.items['model:lightgbm']
  expect(win.summary).toMatch(/on these past weeks\. That is not evidence of future accuracy\./)
  expect(loaded.items.limitations.facts.find((x) => x.label === 'Cause of the tail change')!.value).toBe('Not established by this experiment')
  for (const item of [loaded.scope, ...Object.values(loaded.items)]) expect(`${item.summary} ${item.why ?? ''}`).not.toMatch(/\bwill\b|because|caused by|due to/i)
})

test('an empty comparison or backtest never reaches the page: the contract rejects it and the Lab says so', async () => {
  const f = labFixture(), base = mock()
  const noModels = structuredClone(f.comparison); noModels.validation.models = []
  await expect(validatedLab({ ...base, getComparison: async () => noModels }).getComparison()).rejects.toMatchObject({ code: 'BAD_RESPONSE', message: expect.stringMatching(/validation.models: expected 7 items/) })
  const noPoints: LabTransport = { ...base, getBacktest: async (r, m, s, sig) => { const b = (await base.getBacktest(r, m, s, sig)) as LabBacktest; b.folds[0].points = []; return b } }
  mount(noPoints)
  await board()
  expect(await screen.findByText(/points: expected 8 items/)).toBeInTheDocument()
  expect(screen.queryByRole('slider')).not.toBeInTheDocument() // no chart drawn from a partial fold
})

test('the Lab offers shortcuts to the chart and the matrix, and the chart shortcut exists only while there is a chart', async () => {
  const user = userEvent.setup()
  const base = mock()
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  mount({ ...base, getBacktest: async (r, m, s, sig) => { await gate; return base.getBacktest(r, m, s, sig) } })
  const nav = await screen.findByRole('navigation', { name: 'Lab shortcuts' })
  expect(within(nav).getByRole('button', { name: 'Skip to model comparison' })).toBeInTheDocument()
  expect(within(nav).queryByRole('button', { name: 'Skip to forecast chart' })).not.toBeInTheDocument() // folds still loading: nothing to jump to
  release()
  const jump = await within(nav).findByRole('button', { name: 'Skip to forecast chart' })
  await user.click(jump)
  expect(await chart()).toHaveFocus()
  await user.click(within(nav).getByRole('button', { name: 'Skip to model comparison' }))
  expect(screen.getByRole('region', { name: 'Validation leaderboard' })).toHaveFocus()
})

test('the shortcuts come before every other control in the Lab, so one Tab after "Skip to content" reaches them', async () => {
  mount()
  await chart()
  const main = document.getElementById('main')!
  const first = main.querySelector<HTMLElement>('button, a[href], input, select, [tabindex="0"]')!
  expect(first).toHaveAccessibleName('Skip to forecast chart')
})

test('the chart heading, legend and the split note share one row, and the legend names what the marks mean', async () => {
  mount()
  const slider = await chart()
  const row = slider.previousElementSibling as HTMLElement
  expect(within(row).getByRole('heading', { name: 'Historical forecasts' })).toBeInTheDocument()
  expect(within(row).getAllByRole('listitem').map((l) => l.textContent)).toEqual(['Actual', 'LightGBM', '80% interval', 'Outside its interval'])
  expect(within(row).getByText('Validation folds, used for selection')).toBeInTheDocument()
})

test('heat cells carry their step fill and ink unchanged when selected or focused', async () => {
  const user = userEvent.setup()
  mount()
  await chart()
  const cell = within(await board()).getByRole('button', { name: /^Naive, 2 weeks ahead, MAE/ })
  const fill = cell.style.background, ink = cell.style.color
  expect(fill).toMatch(/var\(--heat-\d\)/)
  cell.focus()
  expect(cell).toHaveFocus()
  await user.click(cell)
  expect(cell).toHaveAttribute('aria-pressed', 'true')
  expect(cell.style.background).toBe(fill)
  expect(cell.style.color).toBe(ink)
})
