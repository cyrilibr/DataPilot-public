import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import App from './App'
import { createApi } from './api/config'
import { CopilotError, type CopilotApi, type CopilotResponse } from './api/copilot-types'
import { validatedLab } from './api/lab-validate'
import { describeError, formatCell, hasTie, SUGGESTIONS } from './lib/copilot'
import { createMockApi } from './mock/api'
import { CONTRACT_EXAMPLES, createFixtureCopilotApi, ILLUSTRATIVE, normalize, RECORDED } from './mock/copilot'
import { createMockLabApi } from './mock/lab'

const lab = validatedLab(createMockLabApi(undefined, { latency: 0 }))
const fixture = () => createFixtureCopilotApi({ latency: 0 })
const mount = (copilot?: CopilotApi, mode: 'mock' | 'real' = 'mock') => {
  window.location.hash = '#copilot'
  return render(<App api={createMockApi(undefined, { latency: 0 })} lab={lab} mode={mode} copilot={copilot} />)
}
const box = () => screen.findByRole('textbox', { name: 'Your question' })
const ask = async (user: ReturnType<typeof userEvent.setup>, q: string) => {
  const b = await box()
  await user.clear(b)
  await user.type(b, q)
  await user.click(screen.getByRole('button', { name: 'Ask' }))
}
const scripted = (run: () => Promise<CopilotResponse>): CopilotApi => ({ origin: 'fixture', ask: run })

afterEach(() => { window.location.hash = ''; vi.restoreAllMocks() })

describe('not enabled (the default)', () => {
  test('says so, lets the user draft, and sends nothing', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const user = userEvent.setup()
    mount()
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Copilot' })).toBeInTheDocument()
    expect(screen.getAllByText('Not enabled').length).toBeGreaterThan(0)
    expect(screen.getByText('Not authorized')).toBeInTheDocument() // the assisted lane
    expect(screen.getByRole('heading', { name: 'Live Copilot is not enabled' })).toBeInTheDocument()
    const b = await box()
    const send = screen.getByRole('button', { name: 'Ask' })
    expect(send).toHaveAttribute('aria-disabled', 'true')
    expect(b).toHaveAccessibleDescription(/Live Copilot is not enabled, so this question cannot be sent/)
    expect(send).toHaveAccessibleDescription(/Live Copilot is not enabled, so this question cannot be sent/) // the reason is on the button too
    await user.type(b, 'Show GMV{Enter}')
    await user.click(send)
    expect((b as HTMLTextAreaElement).value.trim()).toBe('Show GMV') // drafted (Enter is a newline while sending is impossible), not submitted
    expect(screen.queryAllByRole('article')).toHaveLength(0)
    expect(screen.queryByText(/R\$[\d,]+/)).not.toBeInTheDocument() // no fabricated figure
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  test('real mode and the query string never connect a Copilot, and the real API is only ever read', () => {
    const real = createApi({ VITE_API_MODE: 'real', VITE_API_BASE_URL: 'http://localhost:1' }, '?copilot=fixture')
    expect(real.copilot).toBeUndefined()
    expect(createApi({}, '').copilot).toBeUndefined()
    expect(createApi({}, '?copilot=fixture').copilot?.origin).toBe('fixture')
  })

  // Guard only: the mock API never uses fetch, so this cannot catch a transport added behind the same props. The real-mode network capture is in the handoff.
  test('mounting the workspace makes no fetch', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    for (const mode of ['mock', 'real'] as const) {
      const { unmount } = mount(undefined, mode)
      await screen.findByText(/Dataset/)
      unmount()
    }
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  test('a suggestion fills the box with the keyboard, keeps focus visible in the composer and submits nothing', async () => {
    const user = userEvent.setup()
    mount()
    const b = await box()
    const first = screen.getByRole('button', { name: SUGGESTIONS[0].questions[0] })
    first.focus()
    await user.keyboard('{Enter}')
    expect(b).toHaveValue(SUGGESTIONS[0].questions[0])
    expect(b).toHaveFocus()
    expect(screen.queryAllByRole('article')).toHaveLength(0)
  })

  test('a failed scope load shows its error and a retry instead of dataset facts', async () => {
    const api = createMockApi('unavailable', { latency: 0 })
    window.location.hash = '#copilot'
    render(<App api={api} lab={lab} mode="mock" />)
    expect(await screen.findByText('Dataset facts are unavailable')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Ask' })).toHaveAttribute('aria-disabled', 'true')
  })
})

describe('fixture replay', () => {
  test('renders a contract example as a labelled fixture, with its cited row and evidence', async () => {
    const user = userEvent.setup()
    mount(fixture())
    await screen.findByText(/Dataset/)
    await ask(user, 'what was aov')
    const card = await screen.findByRole('article')
    expect(within(card).getByText('Average delivered merchandise value was BRL 100.00 for 1 eligible order.')).toBeInTheDocument()
    expect(within(card).getByText('Fixture replay')).toBeInTheDocument()
    expect(within(card).getByText(/Recorded fixture: Contract example\. Not a live answer\./)).toBeInTheDocument()
    expect(within(card).getByText('gold.v_daily_kpis · synthetic-demo-1 · 2018-01-08 to 2018-01-09, end excluded')).toBeInTheDocument() // the answer's own scope, not the page's
    expect(within(card).getByText('R$100.00', { selector: 'p' })).toBeInTheDocument()
    await user.click(within(card).getByRole('radio', { name: 'Table' }))
    const row = within(card).getByRole('table', { name: /Rows are in the reported order/ }).querySelector('tr[data-cited]')!
    expect(row).toHaveTextContent('Cited row.')
    await user.click(within(card).getByRole('button', { name: /Evidence for/ }))
    const panel = await screen.findByRole('dialog')
    expect(panel).toHaveTextContent('Recorded fixture: Contract example. Not a live answer.')
    expect(panel).toHaveTextContent('FROM gold.v_daily_kpis WHERE purchase_date >= $1 AND purchase_date < $2 LIMIT 1')
    expect(panel).toHaveTextContent('$1 = 2018-01-08, $2 = 2018-01-09')
    expect(panel).toHaveTextContent('No request was made.')
    expect(panel).not.toHaveTextContent('POST /api/v1/copilot/turns')
    expect(panel).toHaveTextContent('Synthetic data from the built-in mock API')
  })

  test('an unavailable ratio is shown as unavailable, with no chart, never as zero', async () => {
    const user = userEvent.setup()
    mount(fixture())
    await screen.findByText(/Dataset/)
    await ask(user, 'Show AOV by day')
    const card = await screen.findByRole('article')
    expect(within(card).queryByRole('img')).not.toBeInTheDocument()
    expect(within(card).queryByRole('radio')).not.toBeInTheDocument() // table only
    const cited = card.querySelector('tr[data-cited]')!
    expect(cited).toHaveTextContent('Unavailable')
    expect(card).toHaveTextContent('Fixture adapter (simulated inference) replay demo-1') // provider.mode is fixture, not deterministic
    expect(within(card).getByText(/Unavailable is not zero/)).toBeInTheDocument()
  })

  test('a series keeps its zero bucket, and the chart names every bucket in its summary', async () => {
    const user = userEvent.setup()
    mount(fixture())
    await screen.findByText(/Dataset/)
    await ask(user, 'Show GMV by day')
    const chart = await screen.findByRole('img', { name: /3 buckets from 2018-01-07 to 2018-01-10 \(excluded\)\. Highest R\$100\.00, lowest R\$0\.00/ })
    expect(chart).toBeInTheDocument()
    await user.click(screen.getByRole('radio', { name: 'Table' }))
    expect(screen.getByRole('cell', { name: 'R$0.00' })).toBeInTheDocument()
  })

  test('a truncated, tied ranking says so and keeps the reported order', async () => {
    const user = userEvent.setup()
    mount(fixture())
    await screen.findByText(/Dataset/)
    await ask(user, 'Top 2 categories by GMV')
    expect(await screen.findByText('Showing 2 of 3 eligible categories. The limit cut the rest.')).toBeInTheDocument()
    expect(screen.getByText(/equal values are listed in code order/)).toBeInTheDocument()
    const list = screen.getByRole('list', { name: 'Categories in reported order' })
    expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['1Category AR$70.00', '2Category BR$70.00'])
  })

  test('clarification offers rewrites that fill the box and do not submit; refusal reads no data', async () => {
    const user = userEvent.setup()
    mount(fixture())
    await screen.findByText(/Dataset/)
    await ask(user, 'Sales')
    const clarify = await screen.findByRole('article')
    expect(within(clarify).getByText('Which sales metric do you mean?')).toBeInTheDocument()
    await user.click(within(clarify).getByRole('button', { name: 'Show GMV' }))
    expect(await box()).toHaveValue('Show GMV')
    expect(screen.getAllByRole('article')).toHaveLength(1) // not sent
    await ask(user, 'What was profit?')
    const refusal = (await screen.findAllByRole('article'))[0]
    expect(refusal).toHaveTextContent('Profit requires cost data outside the reporting views.')
    expect(refusal).toHaveTextContent('Not supported')
    expect(refusal).toHaveTextContent('No data was read.')
  })

  test('an unrecorded question is a local miss, not an answer', async () => {
    const user = userEvent.setup()
    mount(fixture())
    await screen.findByText(/Dataset/)
    await ask(user, 'What is the weather?')
    expect(await screen.findByText(/No recorded response exists for this question/)).toBeInTheDocument()
    expect(screen.queryByText('Answered')).not.toBeInTheDocument()
  })

  test('Enter asks, Shift+Enter does not, and only one question runs at a time', async () => {
    const user = userEvent.setup()
    let release!: (r: CopilotResponse) => void
    const asked = vi.fn(() => new Promise<CopilotResponse>((r) => { release = r }))
    mount(scripted(asked))
    const b = await box()
    await screen.findByText(/Dataset/)
    await user.type(b, 'Show GMV{Shift>}{Enter}{/Shift}')
    expect(asked).not.toHaveBeenCalled()
    await user.keyboard('{Enter}') // now submits
    await waitFor(() => expect(asked).toHaveBeenCalledTimes(1))
    expect(asked.mock.calls[0] as unknown[]).toEqual([expect.objectContaining({ question: 'Show GMV', expected_dataset_version: 'synthetic-demo-1' }), expect.anything()])
    await user.type(b, 'Show freight')
    expect(screen.getByRole('button', { name: 'Ask' })).toHaveAttribute('aria-disabled', 'true')
    await user.keyboard('{Enter}')
    expect(asked).toHaveBeenCalledTimes(1)
    release(CONTRACT_EXAMPLES.rejected)
    expect(await screen.findByText('Not supported')).toBeInTheDocument()
  })

  test('a running question can be cancelled, and nothing is recorded for it', async () => {
    const user = userEvent.setup()
    mount(scripted(() => new Promise(() => {})))
    await screen.findByText(/Dataset/)
    await ask(user, 'Show GMV')
    await user.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(await screen.findByText('Cancelled. No answer was recorded.')).toBeInTheDocument()
    expect(screen.queryByText('Answered')).not.toBeInTheDocument()
  })
})

describe('failures', () => {
  test('a transient failure offers a retry that asks again; the earlier answer is not kept', async () => {
    const user = userEvent.setup()
    let n = 0
    mount(scripted(async () => { if (n++ === 0) throw new CopilotError(504, 'TURN_TIMEOUT', 'timed out', 'abc'); return CONTRACT_EXAMPLES.rejected }))
    await screen.findByText(/Dataset/)
    await ask(user, 'Show GMV')
    expect(await screen.findByText('The question timed out')).toBeInTheDocument()
    expect(screen.getByText('Request ID abc')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Not supported')).toBeInTheDocument()
    expect(n).toBe(2)
  })

  test('a changed dataset asks for a reload and an explicit new question, never an automatic re-run', async () => {
    const user = userEvent.setup()
    const run = vi.fn(async (): Promise<CopilotResponse> => { throw new CopilotError(409, 'DATASET_CHANGED', 'changed') })
    mount(scripted(run))
    await screen.findByText(/Dataset/)
    await ask(user, 'Show GMV')
    expect(await screen.findByText('The published dataset changed')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Reload dataset' }))
    await screen.findByText('The published dataset changed')
    expect(run).toHaveBeenCalledTimes(1)
  })
})

describe('contract helpers and fixtures', () => {
  test('error codes map to retry, reload or neither as the contract implies', () => {
    const d = (code: CopilotError['code']) => describeError(new CopilotError(0, code, 'm'))
    for (const c of ['BUSY', 'INTERNAL_ERROR', 'PROVIDER_TIMEOUT', 'TURN_TIMEOUT', 'PROVIDER_UNAVAILABLE', 'DATA_UNAVAILABLE'] as const) expect(d(c).retry).toBe(true)
    for (const c of ['ORIGIN_DENIED', 'REQUEST_LIMIT', 'RESULT_LIMIT', 'VALIDATION_ERROR', 'UNSUPPORTED_MEDIA'] as const) expect(d(c).retry).toBe(false)
    expect(d('DATASET_CHANGED')).toMatchObject({ retry: false, reload: true })
  })

  test('null is unavailable and zero stays zero; ties are consecutive equal values', () => {
    expect(formatCell({ metric: 'aov_brl', unit: 'BRL' }, null)).toBe('Unavailable')
    expect(formatCell({ metric: 'aov_brl', unit: 'BRL' }, '0.00')).toBe('R$0.00')
    expect(formatCell({ metric: 'orders_placed', unit: 'orders' }, 1234)).toBe('1,234')
    expect(hasTie([['a', 'A', '70.00'], ['b', 'B', '70.00']], 2)).toBe(true)
    expect(hasTie([['a', 'A', '70.00'], ['b', 'B', '60.00']], 2)).toBe(false)
  })

  test('every fixture is structurally a contract result: row width, citation and counts', () => {
    for (const { response } of RECORDED) {
      if (response.status !== 'answered') continue
      const { table, returned_rows, evidence } = response.result
      expect(returned_rows).toBe(table.rows.length)
      for (const r of table.rows) expect(r).toHaveLength(table.columns.length)
      if (response.citation) expect(response.citation.row).toBeLessThan(table.rows.length)
      expect(evidence.sql).not.toMatch(/\b(insert|update|delete|drop|alter)\b/i)
      expect(Math.max(...evidence.sql.match(/\$(\d)/g)!.map((p) => +p.slice(1)))).toBe(evidence.bindings.length) // every placeholder has a binding
    }
    expect(ILLUSTRATIVE.rank.result.available_rows).toBeGreaterThan(ILLUSTRATIVE.rank.result.returned_rows)
    expect(SUGGESTIONS.flatMap((g) => g.questions)).not.toHaveLength(0)
    expect(normalize('  What   was AOV? ')).toBe('what was aov')
  })
})
