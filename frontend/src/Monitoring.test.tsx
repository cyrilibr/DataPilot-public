import { LazyMotion } from 'motion/react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ApiError } from './api/errors'
import { createHttpOperationsApi } from './api/http'
import type { OperationsApi } from './api/operations-types'
import { validatedOperations } from './api/operations-validate'
import { EvidencePanel } from './components/EvidencePanel'
import { Monitoring } from './components/Monitoring'
import {
  OPERATIONS_FIXTURE,
  buildOperationsHealthFixture,
  buildOperationsPipelineFixture,
  createMockOperationsApi,
  type OperationsScenario,
} from './mock/operations'
import features from './motion-features'
import { EvidenceProvider } from './state/evidence'
import { trackDeadlineTimers } from './test-timers'

const fixture = (scenario: OperationsScenario = 'healthy', latency = 0): OperationsApi =>
  validatedOperations(createMockOperationsApi(scenario, { latency }))

function mountMonitoring(api?: OperationsApi, mode: 'mock' | 'real' = 'mock') {
  return render(
    <LazyMotion features={features}>
      <EvidenceProvider>
        <main id="main" tabIndex={-1}>
          <Monitoring api={api} mode={mode} />
        </main>
        <EvidencePanel />
      </EvidenceProvider>
    </LazyMotion>,
  )
}

beforeEach(() => {
  window.history.replaceState(null, '', '#monitoring')
})

afterEach(() => {
  window.history.replaceState(null, '', '#')
  vi.useRealTimers()
})

describe('System Monitoring workspace integration', () => {
  test('renders an honest unconnected state when no OperationsApi is provided', () => {
    mountMonitoring(undefined, 'real')
    expect(screen.getByText('System Monitoring is not connected')).toBeInTheDocument()
    expect(screen.getByText(/No Operations client is configured/)).toBeInTheDocument()
  })

  test('loads only /operations/health, preserves independent observation timestamps and hash, and never polls automatically', async () => {
    vi.useFakeTimers()
    const getHealth = vi.fn(() => Promise.resolve(buildOperationsHealthFixture('healthy')))
    const getPipeline = vi.fn(() => Promise.resolve(buildOperationsPipelineFixture('healthy')))
    const api = validatedOperations({ getHealth, getPipeline })

    mountMonitoring(api, 'real')
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(screen.getByRole('heading', { level: 1, name: 'System Monitoring' })).toBeInTheDocument()
    expect(getHealth).toHaveBeenCalledTimes(1)
    expect(getPipeline).not.toHaveBeenCalled()
    expect(window.location.hash).toBe('#monitoring')

    const h = buildOperationsHealthFixture('healthy')
    const tsRegion = screen.getByRole('region', { name: 'Observation timestamps' })
    expect(within(tsRegion).getByText(h.generated_at)).toBeInTheDocument()
    expect(within(tsRegion).getByText(h.readiness.observed_at)).toBeInTheDocument()
    expect(within(tsRegion).getByText(h.components.observed_at)).toBeInTheDocument()
    expect(within(tsRegion).getByText(h.orchestration.observed_at)).toBeInTheDocument()

    // Advance 2 minutes: zero automatic polling calls occur.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000)
    })
    expect(getHealth).toHaveBeenCalledTimes(1)
    expect(getPipeline).not.toHaveBeenCalled()
  })

  test('displays fixture provenance in mock mode and omits fixture labels in real mode', async () => {
    const user = userEvent.setup()
    const { unmount } = mountMonitoring(fixture('healthy'), 'mock')

    expect(await screen.findByText('Fixture data: synthetic operations evidence')).toBeInTheDocument()
    const pubRegion = await screen.findByRole('region', { name: 'Published dataset' })
    await user.click(within(pubRegion).getByText('About this fixture'))
    expect(within(pubRegion).getByText(OPERATIONS_FIXTURE.backend_contract_commit)).toBeInTheDocument()
    expect(within(pubRegion).getByText(OPERATIONS_FIXTURE.kind)).toBeInTheDocument()
    unmount()

    mountMonitoring(fixture('healthy'), 'real')
    await screen.findByRole('region', { name: 'Published dataset' })
    expect(screen.queryByText(/Fixture data/)).not.toBeInTheDocument()
    expect(screen.queryByText('About this fixture')).not.toBeInTheDocument()
  })

  test('renders readiness states, database checks, and publication epistemic states across ready, degraded, missing publication, and DB failure', async () => {
    // 1. Ready
    const r1 = mountMonitoring(fixture('healthy'), 'real')
    const readyPanel = await screen.findByRole('region', { name: 'System readiness' })
    expect(within(readyPanel).getByText('Ready')).toBeInTheDocument()
    expect(within(readyPanel).getByText('OK')).toBeInTheDocument()
    const pub1 = screen.getByRole('region', { name: 'Published dataset' })
    expect(within(pub1).getByText(/not operational staleness/i)).toBeInTheDocument()
    expect(within(pub1).getByText(/5 m 10 s \(310 s\) · informational/)).toBeInTheDocument()
    r1.unmount()

    // 2. Degraded (catalog unavailable)
    const r2 = mountMonitoring(fixture('degraded'), 'real')
    const degPanel = await screen.findByRole('region', { name: 'System readiness' })
    expect(within(degPanel).getByText('Degraded')).toBeInTheDocument()
    expect(within(degPanel).getByText('Unavailable')).toBeInTheDocument()
    expect(within(degPanel).getByText(/optional readiness components are unavailable \(Data Catalog\)/i)).toBeInTheDocument()
    r2.unmount()

    // 3. Not ready: missing publication (DB ok, publication missing -> epistemic Unavailable)
    const r3 = mountMonitoring(fixture('not_ready_missing_publication'), 'real')
    const missPanel = await screen.findByRole('region', { name: 'System readiness' })
    expect(within(missPanel).getByText('Not ready')).toBeInTheDocument()
    expect(within(missPanel).getByText('OK')).toBeInTheDocument()
    expect(within(missPanel).getByText('Missing')).toBeInTheDocument()
    expect(within(missPanel).getByText('Unavailable')).toBeInTheDocument()
    r3.unmount()

    // 4. Not ready: DB failed (DB failed, publication unknown -> epistemic Unknown)
    const r4 = mountMonitoring(fixture('not_ready_db_failed'), 'real')
    const failPanel = await screen.findByRole('region', { name: 'System readiness' })
    expect(within(failPanel).getByText('Not ready')).toBeInTheDocument()
    expect(within(failPanel).getByText('Failed')).toBeInTheDocument()
    expect(within(failPanel).getAllByText('Unknown').length).toBeGreaterThan(0)
    r4.unmount()
  })

  test('displays all six contract-supported subsystems with exact states and cache observation timestamps', async () => {
    const expected = buildOperationsHealthFixture('degraded')
    const r1 = mountMonitoring(fixture('degraded'), 'real')

    const compPanel = await screen.findByRole('region', { name: 'Component health' })
    const cards = within(compPanel).getAllByRole('article')
    expect(cards).toHaveLength(6)

    const dbCard = within(compPanel).getByRole('article', { name: 'Database' })
    expect(within(dbCard).getByText('OK')).toBeInTheDocument()
    expect(within(dbCard).getByText(`Observed ${expected.readiness.observed_at}`)).toBeInTheDocument()

    const pubCard = within(compPanel).getByRole('article', { name: 'Published dataset' })
    expect(within(pubCard).getAllByText('Observed').length).toBeGreaterThan(0)
    expect(within(pubCard).getByText(`Observed ${expected.publication.observed_at}`)).toBeInTheDocument()

    const catCard = within(compPanel).getByRole('article', { name: 'Data Catalog' })
    expect(within(catCard).getAllByText('Unavailable').length).toBeGreaterThan(0)
    expect(within(catCard).getByText(`Observed ${expected.components.observed_at}`)).toBeInTheDocument()

    const qiCard = within(compPanel).getByRole('article', { name: 'Quality inventory' })
    expect(within(qiCard).getByText('Loaded')).toBeInTheDocument()
    expect(within(qiCard).getByRole('link', { name: 'Open Quality Center' })).toHaveAttribute('href', '#quality')

    const labCard = within(compPanel).getByRole('article', { name: 'Forecasting Lab' })
    expect(within(labCard).getByText('Stale')).toBeInTheDocument()
    expect(within(labCard).getByText(/do not match the observed publication snapshot/i)).toBeInTheDocument()
    expect(within(labCard).getByRole('link', { name: 'Open Lab' })).toHaveAttribute('href', '#forecasting')

    const copCard = within(compPanel).getByRole('article', { name: 'AI Copilot' })
    const copStatus = within(copCard).getByText('Configured')
    expect(copStatus).toBeInTheDocument()
    // M2: Configured backend executor must never use green positive styling or claim working health.
    expect(copStatus.className).not.toContain('text-positive')
    expect(within(copCard).getByText(/not proof of working health/i)).toBeInTheDocument()
    expect(within(copCard).getByRole('link', { name: 'Open Copilot' })).toHaveAttribute('href', '#copilot')
    r1.unmount()

    // Verify unobservable Forecasting Lab and not_activated Copilot are never collapsed into healthy.
    const r2 = mountMonitoring(fixture('not_ready_db_failed'), 'real')
    const comp2 = await screen.findByRole('region', { name: 'Component health' })
    const unobsLab = within(comp2).getByRole('article', { name: 'Forecasting Lab' })
    expect(within(unobsLab).getByText('Unobservable')).toBeInTheDocument()
    expect(within(unobsLab).getByText(/heavy evidence probe failed or no published dataset was observed/i)).toBeInTheDocument()
    expect(within(within(comp2).getByRole('article', { name: 'AI Copilot' })).getByText('Not activated')).toBeInTheDocument()
    r2.unmount()
  })

  test('renders Quality status honestly across retained, non-retained runtime counts, and withheld inventory-unavailable states', async () => {
    // 1. Degraded with retained failures + deep links into Quality Center.
    const r1 = mountMonitoring(fixture('degraded'), 'real')
    const q1 = await screen.findByRole('region', { name: 'Quality status' })
    expect(within(q1).getByText('Historical')).toBeInTheDocument()
    expect(within(q1).getByText(/do not alone certify the entire publication gate/i)).toBeInTheDocument()
    expect(within(q1).getByRole('link', { name: 'Open Quality Center' })).toHaveAttribute('href', '#quality')
    const failedLink = within(q1).getByRole('link', { name: /Failed/ })
    expect(failedLink).toHaveAttribute('href', '#quality?status=failed')
    expect(failedLink).toHaveTextContent('2')
    const passedLink = within(q1).getByRole('link', { name: /Passed/ })
    expect(passedLink).toHaveAttribute('href', '#quality?status=passed')
    expect(passedLink).toHaveTextContent('54')
    r1.unmount()

    // 2. Non-retained: evidence is Unavailable yet 5 runtime checks + 54 unavailable counts are shown truthfully.
    const r2 = mountMonitoring(fixture('window_truncated_outside_window'), 'real')
    const q2 = await screen.findByRole('region', { name: 'Quality status' })
    expect(within(q2).getByText('Not retained')).toBeInTheDocument()
    expect(within(q2).getByText(/54 unavailable \(never counted as passing\)/)).toBeInTheDocument()
    r2.unmount()

    // 3. Inventory unavailable: counts withheld and Open Quality Center link omitted.
    const r3 = mountMonitoring(fixture('ledger_not_installed'), 'real')
    const q3 = await screen.findByRole('region', { name: 'Quality status' })
    expect(within(q3).getByText(/Quality check counts unavailable \(Quality inventory unavailable\)/)).toBeInTheDocument()
    expect(within(q3).queryByRole('link', { name: 'Open Quality Center' })).not.toBeInTheDocument()
    r3.unmount()
  })

  test('renders Pipeline monitoring bounded totals, active-run supervision, ledger failures, and Engineering deep links', async () => {
    // 1. Active run awaiting recovery: MUST stay Running, never relabelled interrupted, with deep link to #engineering?run=6.
    const r1 = mountMonitoring(fixture('active_run_awaiting_recovery'), 'real')
    const p1 = await screen.findByRole('region', { name: 'Pipeline monitoring' })
    expect(within(p1).getAllByText('Running').length).toBeGreaterThan(0)
    expect(within(p1).getByText('Not held')).toBeInTheDocument()
    expect(within(p1).getByText(/Awaiting recovery \(lock not held past 30 s grace\)/)).toBeInTheDocument()
    expect(within(p1).getByText(/never relabelled interrupted/i)).toBeInTheDocument()
    expect(within(p1).getByRole('link', { name: 'Inspect Run #6 in Engineering' })).toHaveAttribute('href', '#engineering?run=6')
    expect(within(p1).getByRole('link', { name: 'Open Run #1 in Engineering' })).toHaveAttribute('href', '#engineering?run=1')
    expect(within(p1).getByRole('link', { name: /Failed/ })).toHaveAttribute('href', '#engineering?state=failed')
    expect(within(p1).getByRole('link', { name: 'Open Engineering' })).toHaveAttribute('href', '#engineering')
    r1.unmount()

    // 2. Young grace (< 30 s) -> Unknown epistemic supervision state.
    const r2 = mountMonitoring(fixture('active_run_young_grace'), 'real')
    const p2 = await screen.findByRole('region', { name: 'Pipeline monitoring' })
    expect(within(p2).getByText('Unknown')).toBeInTheDocument()
    expect(within(p2).getByText(/within 30 s startup grace/i)).toBeInTheDocument()
    r2.unmount()

    // 3. Truncated 50-run window with outside_window attribution (no lifetime totals).
    const r3 = mountMonitoring(fixture('window_truncated_outside_window'), 'real')
    const p3 = await screen.findByRole('region', { name: 'Pipeline monitoring' })
    expect(within(p3).getByText(/Truncated at 50 runs \(no lifetime totals\)/)).toBeInTheDocument()
    expect(within(p3).getByText('Outside recent window')).toBeInTheDocument()
    r3.unmount()

    // 4. Independent ledger failure (timeout) while readiness and publication remain Observed.
    const r4 = mountMonitoring(fixture('ledger_unavailable_timeout'), 'real')
    const ready4 = await screen.findByRole('region', { name: 'System readiness' })
    expect(within(ready4).getByText('Ready')).toBeInTheDocument()
    const p4 = screen.getByRole('region', { name: 'Pipeline monitoring' })
    expect(within(p4).getAllByText(/Ledger query timed out/).length).toBeGreaterThan(0)
    expect(within(p4).getByText(/\(timeout\)/)).toBeInTheDocument()
    r4.unmount()
  })

  test('integrates Horizon Evidence Inspector across scope, readiness, subsystem cards, quality, and orchestration', async () => {
    const user = userEvent.setup()
    mountMonitoring(fixture('healthy'), 'mock')

    await screen.findByRole('region', { name: 'System readiness' })
    await user.click(screen.getByRole('button', { name: 'Workspace evidence' }))

    const scopeDialog = await screen.findByRole('dialog', { name: 'Evidence' })
    expect(within(scopeDialog).getByRole('heading', { level: 2, name: 'System Monitoring' })).toBeInTheDocument()
    expect(within(scopeDialog).getByText('Synthetic data from the built-in mock API')).toBeInTheDocument()
    expect(within(scopeDialog).getByText(/GET \/api\/v1\/operations\/health\s+\(answered\)/)).toBeInTheDocument()
    await user.click(within(scopeDialog).getByRole('button', { name: 'Close evidence panel' }))

    // Inspect Forecasting Lab subsystem card.
    const compPanel = screen.getByRole('region', { name: 'Component health' })
    await user.click(within(compPanel).getByRole('button', { name: 'Inspect evidence for Forecasting Lab' }))
    const labDialog = await screen.findByRole('dialog', { name: 'Evidence' })
    expect(within(labDialog).getByRole('heading', { level: 2, name: 'Forecasting Lab' })).toBeInTheDocument()
    expect(within(labDialog).getByText('Available (available)')).toBeInTheDocument()
    await user.click(within(labDialog).getByRole('button', { name: 'Close evidence panel' }))

    // Inspect AI Copilot and Data Catalog evidence to confirm accurate app.state sourcing (not heavy cache computation).
    await user.click(within(compPanel).getByRole('button', { name: 'Inspect evidence for AI Copilot' }))
    const copDialog = await screen.findByRole('dialog', { name: 'Evidence' })
    expect(within(copDialog).getByText(/app\.state\.copilot_executor/i)).toBeInTheDocument()
    await user.click(within(copDialog).getByRole('button', { name: 'Close evidence panel' }))

    // Inspect Pipeline monitoring section.
    const pipePanel = screen.getByRole('region', { name: 'Pipeline monitoring' })
    await user.click(within(pipePanel).getByRole('button', { name: 'Inspect evidence' }))
    const pipeDialog = await screen.findByRole('dialog', { name: 'Evidence' })
    expect(within(pipeDialog).getByRole('heading', { level: 2, name: 'Bounded orchestration summary' })).toBeInTheDocument()
  })

  test('handles default-disabled 404 guidance, malformed-200 X-Request-ID, network error, and manual refresh recovery', async () => {
    const user = userEvent.setup()

    // 1. Default-disabled / generic 404 NOT_FOUND with honest non-claiming explanation and request ID.
    const r1 = mountMonitoring(fixture('disabled'), 'real')
    expect(await screen.findByText('Operations routes are disabled or unavailable')).toBeInTheDocument()
    expect(screen.getByText(/404 NOT_FOUND for \/api\/v1\/operations\/health/i)).toBeInTheDocument()
    expect(screen.getByText(/routes may be disabled, request headers may have been refused, or the route may not exist on this server/i)).toBeInTheDocument()
    expect(screen.queryByText(/unreachable/i)).not.toBeInTheDocument()
    expect(screen.getByText('Request ID demo-operations-01')).toBeInTheDocument()
    r1.unmount()

    // 2. Network error.
    const netApi = validatedOperations({
      getHealth: () => Promise.reject(new ApiError(0, 'NETWORK_ERROR', 'Cannot reach API.')),
      getPipeline: () => Promise.reject(new ApiError(0, 'NETWORK_ERROR', 'Cannot reach API.')),
    })
    const r2 = mountMonitoring(netApi, 'real')
    expect(await screen.findByText('Operational health could not be loaded')).toBeInTheDocument()
    expect(screen.getByText(/could not be reached/i)).toBeInTheDocument()
    r2.unmount()

    // 3. Real HTTP transport returning malformed 200 JSON with X-Request-ID, then recovering on Try again + manual Refresh.
    let calls = 0
    const fetchMock = vi.fn(() => {
      calls += 1
      if (calls === 1) {
        return Promise.resolve(
          new Response(JSON.stringify({ broken_health: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'X-Request-ID': 'req-mon-malformed-200' },
          }),
        )
      }
      return Promise.resolve(
        new Response(JSON.stringify(buildOperationsHealthFixture('healthy')), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'X-Request-ID': `req-mon-ok-${calls}` },
        }),
      )
    })
    const httpApi = validatedOperations(createHttpOperationsApi('http://localhost:8000', fetchMock as unknown as typeof fetch))

    mountMonitoring(httpApi, 'real')
    expect(await screen.findByText('Operational health could not be loaded')).toBeInTheDocument()
    expect(screen.getByText('Request ID req-mon-malformed-200')).toBeInTheDocument()

    const tryAgainBtn = screen.getByRole('button', { name: 'Try again' })
    tryAgainBtn.focus()
    await user.click(tryAgainBtn)
    expect(await screen.findByRole('region', { name: 'System readiness' })).toBeInTheDocument()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Refresh' }))
    expect(calls).toBe(2)

    await user.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(calls).toBe(3))
  })
})

describe('Monitoring request deadline (DP8-07)', () => {
  test('a health request that never settles ends in a timeout with a working Try again, and never retries on its own', async () => {
    vi.useFakeTimers()
    const timers = trackDeadlineTimers()
    let stall = true
    const f = vi.fn(() => (stall ? new Promise<Response>(() => {}) : Promise.resolve(new Response(JSON.stringify(buildOperationsHealthFixture('healthy')), { status: 200 }))))
    mountMonitoring(validatedOperations(createHttpOperationsApi('http://x', f as unknown as typeof fetch)), 'real')
    expect(screen.getByRole('status', { name: 'Loading system monitoring' })).toBeInTheDocument()

    await act(async () => { await vi.advanceTimersByTimeAsync(29_000) })
    expect(screen.getByRole('status', { name: 'Loading system monitoring' })).toBeInTheDocument()
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    expect(screen.getByText('Operational health could not be loaded')).toBeInTheDocument()
    expect(screen.getByText(/did not respond within 30 seconds/)).toBeInTheDocument()
    expect(timers.pending()).toBe(0)

    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000) })
    expect(f).toHaveBeenCalledTimes(1)

    stall = false
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(screen.getByRole('region', { name: 'Observation timestamps' })).toBeInTheDocument()
    expect(f).toHaveBeenCalledTimes(2)
    expect(timers.pending()).toBe(0)
  })
})
