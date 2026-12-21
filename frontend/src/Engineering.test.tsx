import { LazyMotion } from 'motion/react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ApiError } from './api/errors'
import { createHttpOperationsApi } from './api/http'
import type { OperationsApi, OperationsPipeline } from './api/operations-types'
import { validatedOperations } from './api/operations-validate'
import { Engineering } from './components/Engineering'
import { EvidencePanel } from './components/EvidencePanel'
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

function mountEngineering(api?: OperationsApi, mode: 'mock' | 'real' = 'mock') {
  return render(
    <LazyMotion features={features}>
      <EvidenceProvider>
        <main id="main" tabIndex={-1}>
          <Engineering api={api} mode={mode} />
        </main>
        <EvidencePanel />
      </EvidenceProvider>
    </LazyMotion>,
  )
}

beforeEach(() => {
  window.history.replaceState(null, '', '#engineering')
})

afterEach(() => {
  window.history.replaceState(null, '', '#')
  vi.useRealTimers()
})

describe('Data Engineering Studio workspace integration', () => {
  test('renders an honest unconnected state when no OperationsApi is provided', () => {
    mountEngineering(undefined, 'real')
    expect(screen.getByText('Data Engineering Studio is not connected')).toBeInTheDocument()
    expect(screen.getByText(/No Operations client is configured/)).toBeInTheDocument()
  })

  test('loads /health and /pipeline independently, displays independent timestamps and matching comparison, and never polls automatically', async () => {
    vi.useFakeTimers()
    const getHealth = vi.fn(() => Promise.resolve(buildOperationsHealthFixture('healthy')))
    const getPipeline = vi.fn(() => Promise.resolve(buildOperationsPipelineFixture('healthy')))
    const api = validatedOperations({ getHealth, getPipeline })

    mountEngineering(api, 'real')
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(screen.getByRole('heading', { level: 1, name: 'Data Engineering Studio' })).toBeInTheDocument()
    expect(getPipeline).toHaveBeenCalledTimes(1)
    expect(getHealth).toHaveBeenCalledTimes(1)

    const pipe = buildOperationsPipelineFixture('healthy')
    const health = buildOperationsHealthFixture('healthy')
    const tsRegion = screen.getByRole('region', { name: 'Observation timestamps' })
    expect(within(tsRegion).getByText(pipe.generated_at)).toBeInTheDocument()
    expect(within(tsRegion).getByText(pipe.publication.observed_at)).toBeInTheDocument()
    expect(within(tsRegion).getByText(pipe.orchestration.observed_at)).toBeInTheDocument()
    expect(within(tsRegion).getByText(pipe.dbt_evidence.observed_at)).toBeInTheDocument()

    const cmpRegion = screen.getByRole('status', { name: 'Cross-endpoint publication comparison' })
    expect(within(cmpRegion).getByText('Matching publication across /health and /pipeline')).toBeInTheDocument()
    expect(within(cmpRegion).getByText(pipe.publication.dataset_version!)).toBeInTheDocument()
    expect(within(cmpRegion).getByText(pipe.publication.published_at!)).toBeInTheDocument()
    expect(within(cmpRegion).getAllByText(health.publication.observed_at).length).toBeGreaterThan(0)

    // Advance 2 minutes: zero automatic polling occurs.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000)
    })
    expect(getPipeline).toHaveBeenCalledTimes(1)
    expect(getHealth).toHaveBeenCalledTimes(1)
  })

  test('displays fixture provenance in mock mode and omits fixture labels in real mode', async () => {
    const user = userEvent.setup()
    const { unmount } = mountEngineering(fixture('healthy'), 'mock')

    expect(await screen.findByText('Fixture data: synthetic operations evidence')).toBeInTheDocument()
    const pubRegion = await screen.findByRole('region', { name: 'Publication & attribution' })
    await user.click(within(pubRegion).getByText('About this fixture'))
    expect(within(pubRegion).getByText(OPERATIONS_FIXTURE.backend_contract_commit)).toBeInTheDocument()
    expect(within(pubRegion).getByText(OPERATIONS_FIXTURE.kind)).toBeInTheDocument()
    unmount()

    mountEngineering(fixture('healthy'), 'real')
    await screen.findByRole('region', { name: 'Publication & attribution' })
    expect(screen.queryByText(/Fixture data/)).not.toBeInTheDocument()
    expect(screen.queryByText('About this fixture')).not.toBeInTheDocument()
  })

  test('renders exact publication identity, microsecond timestamp attribution, and attributed run jump', async () => {
    const user = userEvent.setup()
    const expected = buildOperationsPipelineFixture('healthy')
    mountEngineering(fixture('healthy'), 'real')

    const pubRegion = await screen.findByRole('region', { name: 'Publication & attribution' })
    expect(within(pubRegion).getAllByText(expected.publication.dataset_version!).length).toBeGreaterThan(0)
    expect(within(pubRegion).getAllByText(expected.publication.published_at!).length).toBeGreaterThan(0)
    expect(within(pubRegion).getByText(/5 m 10 s \(310 s\) · informational/)).toBeInTheDocument()
    expect(within(pubRegion).getByText(/not a staleness signal/i)).toBeInTheDocument()
    expect(within(pubRegion).getByText(/Matched to Run #1 using exact dataset_version and microsecond published_at/)).toBeInTheDocument()

    await user.click(within(pubRegion).getByRole('button', { name: 'Select Run #1' }))
    const inspector = await screen.findByRole('region', { name: 'Run inspector' })
    expect(within(inspector).getByRole('heading', { level: 2, name: 'Run #1' })).toBeInTheDocument()
    expect(window.location.hash).toBe('#engineering?run=1')
  })

  test('filters bounded run history by state and source, preserves window totals, and keeps selected run visible when hidden by filter', async () => {
    const user = userEvent.setup()
    mountEngineering(fixture('active_run_held'), 'mock')

    const runsPanel = await screen.findByRole('region', { name: 'Pipeline runs' })
    const list = within(runsPanel).getByRole('list', { name: 'Pipeline runs' })
    expect(within(list).getAllByRole('listitem')).toHaveLength(6)

    // Click Failed state tile in recent orchestration window -> filters list and updates hash.
    const windowPanel = screen.getByRole('region', { name: 'Recent orchestration window' })
    const failedTile = within(windowPanel).getByRole('button', { name: /Failed/ })
    await user.click(failedTile)
    expect(failedTile).toHaveAttribute('aria-pressed', 'true')
    expect(window.location.hash).toBe('#engineering?state=failed')
    expect(within(runsPanel).getByText(/Showing 1 matching of 6 returned runs/)).toBeInTheDocument()
    expect(within(within(runsPanel).getByRole('list', { name: 'Pipeline runs' })).getAllByRole('listitem')).toHaveLength(1)

    // Select failed Run #2 (which has ingest retry + publish failure).
    await user.click(within(runsPanel).getByRole('link', { name: /Run #2/ }))
    expect(window.location.hash).toBe('#engineering?state=failed&run=2')

    const inspector = screen.getByRole('region', { name: 'Run inspector' })
    expect(within(inspector).getByRole('heading', { level: 2, name: 'Run #2' })).toBeInTheDocument()

    // Change source filter to Olist -> Run #2 is synthetic so it is hidden by filter, yet remains inspectable with a clear notice.
    await user.selectOptions(within(runsPanel).getByRole('combobox', { name: 'Source' }), 'olist')
    expect(window.location.hash).toBe('#engineering?state=failed&source=olist&run=2')
    expect(within(runsPanel).getByText('No returned runs match these filters')).toBeInTheDocument()
    expect(within(inspector).getByText(/Run #2 is hidden by the active run filters/)).toBeInTheDocument()

    // Clearing filters restores all 6 runs while preserving Run #2 selection.
    await user.click(within(inspector).getByRole('button', { name: 'Clear filters' }))
    expect(window.location.hash).toBe('#engineering?run=2')
    expect(within(within(runsPanel).getByRole('list', { name: 'Pipeline runs' })).getAllByRole('listitem')).toHaveLength(6)
    expect(within(inspector).queryByText(/hidden by the active run filters/)).not.toBeInTheDocument()
  })

  test('renders chronological stage attempts, retries, outcomes, error classes, and clock-stepped null durations honestly', async () => {
    const user = userEvent.setup()
    // Build a pipeline with out-of-order attempts and a clock-stepped null duration on a finished run & attempt.
    const custom = buildOperationsPipelineFixture('active_run_held')
    const failedRun = custom.orchestration.runs.find((r) => r.run_id === 2)!
    // Reverse attempts in the payload to prove chronological sorting in the UI.
    failedRun.attempts = [...failedRun.attempts].reverse()
    failedRun.finished_at = '2026-05-01T11:09:59.000000Z'
    failedRun.duration_seconds = null
    const timedOutAttempt = failedRun.attempts.find((a) => a.stage === 'ingest' && a.attempt === 1)!
    timedOutAttempt.finished_at = '2026-05-01T11:09:59.500000Z'
    timedOutAttempt.duration_seconds = null

    const api = validatedOperations({
      getHealth: () => Promise.resolve(buildOperationsHealthFixture('active_run_held')),
      getPipeline: () => Promise.resolve(custom),
    })

    window.history.replaceState(null, '', '#engineering?run=2')
    mountEngineering(api, 'real')

    const runDetails = await screen.findByRole('region', { name: 'Run details' })
    expect(within(runDetails).getByText(/dbt exited with status 1 \(dbt_exit_1\)/)).toBeInTheDocument()
    expect(within(runDetails).getByText('Unavailable (clock step)')).toBeInTheDocument()

    const attemptsPanel = screen.getByRole('region', { name: 'Stage attempts' })
    expect(within(attemptsPanel).getByText(/3 recorded: 2\/3 ingest, 1\/2 publish; 1 retry/)).toBeInTheDocument()

    const table = within(attemptsPanel).getByRole('table', { name: /Chronological stage attempts for pipeline Run #2/ })
    const rows = within(table).getAllByRole('row').slice(1)
    expect(rows).toHaveLength(3)
    // Chronological order: ingest 1 (timed_out, null duration -> Unavailable), ingest 2 (Retry, succeeded), publish 1 (failed).
    expect(rows[0]).toHaveTextContent(/Ingest · Attempt 1/)
    expect(rows[0]).toHaveTextContent('Timed out')
    expect(rows[0]).toHaveTextContent('timeout')
    expect(rows[0]).toHaveTextContent('Unavailable')
    expect(rows[1]).toHaveTextContent(/Ingest · Attempt 2/)
    expect(rows[1]).toHaveTextContent('Retry')
    expect(rows[1]).toHaveTextContent('Loaded')
    expect(rows[2]).toHaveTextContent(/Publish · Attempt 1/)
    expect(rows[2]).toHaveTextContent('Failed')
    expect(rows[2]).toHaveTextContent('dbt_exit_1')

    // Inspect an individual attempt in Horizon Evidence Panel.
    await user.click(within(rows[1]).getByRole('button', { name: /Inspect evidence for Run #2 Ingest attempt 2/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Evidence' })
    expect(within(dialog).getByRole('heading', { level: 2, name: 'Run #2 · Ingest attempt 2' })).toBeInTheDocument()
    expect(within(dialog).getByText('2 (Retry #1)')).toBeInTheDocument()
    expect(within(dialog).getByText('Served by the DataPilot API')).toBeInTheDocument()
  })

  test('represents supervision and recovery states truthfully without relabelling running runs as interrupted', async () => {
    // 1. Awaiting recovery: state MUST remain Running, supervision Not held, awaiting_recovery true.
    window.history.replaceState(null, '', '#engineering?run=6')
    const r1 = mountEngineering(fixture('active_run_awaiting_recovery'), 'real')
    const activeBanner = await screen.findByRole('region', { name: 'Active run supervision' })
    expect(within(activeBanner).getByText('Running')).toBeInTheDocument()
    expect(within(activeBanner).getByText('Not held')).toBeInTheDocument()
    expect(within(activeBanner).getByText(/Awaiting recovery \(lock not held past 30 s grace\)/)).toBeInTheDocument()
    expect(within(activeBanner).getByText(/never relabelled interrupted/i)).toBeInTheDocument()

    const supPanel = screen.getByRole('region', { name: 'Supervision and recovery' })
    expect(within(supPanel).getByText('Not held')).toBeInTheDocument()
    expect(within(supPanel).getByText('Observed')).toBeInTheDocument()
    r1.unmount()

    // 2. Young grace (< 30 s): awaiting_recovery is null -> epistemic Unknown.
    const r2 = mountEngineering(fixture('active_run_young_grace'), 'real')
    const youngBanner = await screen.findByRole('region', { name: 'Active run supervision' })
    expect(within(youngBanner).getByText('Unknown')).toBeInTheDocument()
    expect(within(youngBanner).getByText(/within 30 s startup grace/i)).toBeInTheDocument()
    r2.unmount()

    // 3. Unknown supervision -> epistemic Unknown.
    const r3 = mountEngineering(fixture('active_run_unknown_supervision'), 'real')
    const unkBanner = await screen.findByRole('region', { name: 'Active run supervision' })
    expect(within(unkBanner).getAllByText('Unknown').length).toBeGreaterThan(0)
    expect(within(unkBanner).getByText(/supervision could not be established/i)).toBeInTheDocument()
    r3.unmount()

    // 4. Held supervision with cancel_requested_at, plus finished recovered interrupted Run #4.
    window.history.replaceState(null, '', '#engineering?run=4')
    const r4 = mountEngineering(fixture('active_run_held'), 'real')
    const heldBanner = await screen.findByRole('region', { name: 'Active run supervision' })
    expect(within(heldBanner).getByText('Held')).toBeInTheDocument()
    expect(within(heldBanner).getByText(/held at the orchestration observation instant/i)).toBeInTheDocument()
    expect(within(heldBanner).queryByText(/actively held/i)).not.toBeInTheDocument()
    expect(within(heldBanner).getByText('2026-05-01T12:00:02.000000Z')).toBeInTheDocument()
    const run4Details = screen.getByRole('region', { name: 'Run details' })
    expect(within(run4Details).getByText('Yes — finalized by recovery')).toBeInTheDocument()
    expect(within(run4Details).getByText(/Orchestrator lost \(orchestrator_lost\)/)).toBeInTheDocument()
    r4.unmount()
  })

  test('renders independent historical dbt evidence separately from orchestration history across retained and unavailable states', async () => {
    const user = userEvent.setup()

    // 1. Degraded scenario with partial retained dbt evidence.
    const r1 = mountEngineering(fixture('degraded'), 'real')
    const dbtPanel = await screen.findByRole('region', { name: 'Historical dbt build evidence' })
    expect(within(dbtPanel).getByText('Historical')).toBeInTheDocument()
    expect(within(dbtPanel).getByText('Partial')).toBeInTheDocument()
    expect(within(dbtPanel).getByText('19')).toBeInTheDocument()
    expect(within(dbtPanel).getByText(/this section reads only the dbt evidence retained/i)).toBeInTheDocument()

    await user.click(within(dbtPanel).getByRole('button', { name: 'Inspect evidence' }))
    const dialog = await screen.findByRole('dialog', { name: 'Evidence' })
    expect(within(dialog).getByRole('heading', { level: 2, name: 'Retained dbt build evidence' })).toBeInTheDocument()
    expect(within(dialog).getByText(/Succeeded 19, Errored 1, Skipped 1, Not executed 1/)).toBeInTheDocument()
    r1.unmount()

    // 2. Retained without invocation_started_at + unavailable ledger (read_failed): independent section failures.
    const r2 = mountEngineering(fixture('ledger_unavailable_read_failed'), 'real')
    const pubPanel = await screen.findByRole('region', { name: 'Publication & attribution' })
    expect(within(pubPanel).getByText('Observed')).toBeInTheDocument()

    const orchPanel = screen.getByRole('region', { name: 'Recent orchestration window' })
    expect(within(orchPanel).getAllByText(/Ledger read failed/).length).toBeGreaterThan(0)
    expect(within(orchPanel).getByText(/\(read_failed\)/)).toBeInTheDocument()

    const dbtUnavail = screen.getByRole('region', { name: 'Historical dbt build evidence' })
    expect(within(dbtUnavail).getByText(/invocation_started_at was missing or followed generated_at/i)).toBeInTheDocument()
    r2.unmount()

    // 3. Publication changed during read: attribution and is_current withheld honestly.
    window.history.replaceState(null, '', '#engineering?run=1')
    const r3 = mountEngineering(fixture('publication_changed'), 'real')
    const runPub = await screen.findByRole('region', { name: 'Run publication' })
    expect(within(runPub).getByText('Withheld (publication changed during read)')).toBeInTheDocument()
    const dbtChanged = screen.getByRole('region', { name: 'Historical dbt build evidence' })
    expect(within(dbtChanged).getByText(/observed publication changed during the read/i)).toBeInTheDocument()
    r3.unmount()
  })

  test('handles truncated 50-run window, URL deep links, Back/Forward navigation, and all unavailable-run states', async () => {
    const user = userEvent.setup()

    // 1. Truncated window (50 runs, 10 returned) with deep link to run #1 outside response limit.
    window.history.replaceState(null, '', '#engineering?run=1')
    const r1 = mountEngineering(fixture('window_truncated_outside_window'), 'real')
    const windowPanel = await screen.findByRole('region', { name: 'Recent orchestration window' })
    expect(within(windowPanel).getByText(/Truncated at 50 runs; returning newest 10 \(no lifetime totals\)/)).toBeInTheDocument()

    const inspector = screen.getByRole('region', { name: 'Run inspector' })
    expect(within(inspector).getByText('Run #1 is outside the returned runs')).toBeInTheDocument()
    expect(within(inspector).getByText(/does not mean the run does not exist in history/i)).toBeInTheDocument()

    // Clear selection removes ?run=1 and returns to empty selection prompt.
    await user.click(within(inspector).getByRole('button', { name: 'Clear selection' }))
    expect(window.location.hash).toBe('#engineering')
    expect(within(screen.getByRole('region', { name: 'Run inspector' })).getByText('Select a pipeline run')).toBeInTheDocument()

    // Simulate Back navigation to #engineering?run=60 (exists in truncated window).
    act(() => {
      window.history.replaceState(null, '', '#engineering?run=60')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(await screen.findByRole('heading', { level: 2, name: 'Run #60' })).toBeInTheDocument()
    r1.unmount()

    // 2. Empty ledger with deep-linked run.
    window.history.replaceState(null, '', '#engineering?run=9')
    const r2 = mountEngineering(fixture('ledger_empty'), 'real')
    expect(await screen.findByText('No pipeline runs recorded')).toBeInTheDocument()
    expect(screen.getByText('Run #9 is not in an empty ledger')).toBeInTheDocument()
    r2.unmount()

    // 3. Not-installed ledger with deep-linked run.
    window.history.replaceState(null, '', '#engineering?run=9')
    const r3 = mountEngineering(fixture('ledger_not_installed'), 'real')
    const inspector3 = await screen.findByRole('region', { name: 'Run inspector' })
    expect(within(inspector3).getByText('Run #9 is unavailable')).toBeInTheDocument()
    expect(within(inspector3).getByText(/not_installed/)).toBeInTheDocument()
    r3.unmount()
  })

  test('surfaces default-disabled 404, malformed-200 X-Request-ID, and recovers via manual refresh', async () => {
    const user = userEvent.setup()

    // 1. Default-disabled / generic 404 NOT_FOUND with request ID (never calls valid 404 an unreachable server).
    const r1 = mountEngineering(fixture('disabled'), 'real')
    expect(await screen.findByText('Operations routes are disabled or unavailable')).toBeInTheDocument()
    expect(screen.getByText(/routes may be disabled, request headers may have been refused, or the route may not exist on this server/i)).toBeInTheDocument()
    expect(screen.queryByText(/unreachable/i)).not.toBeInTheDocument()
    expect(screen.getByText('Request ID demo-operations-01')).toBeInTheDocument()
    r1.unmount()

    // 2. Real HTTP transport returning malformed 200 JSON on /pipeline with X-Request-ID header, then recovering on manual retry.
    let pipelineAttempt = 0
    let healthAttempt = 0
    const fetchMock = vi.fn((url: string) => {
      if (url.endsWith('/operations/health')) {
        healthAttempt += 1
        return Promise.resolve(
          new Response(JSON.stringify(buildOperationsHealthFixture('healthy')), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'X-Request-ID': `req-health-${healthAttempt}` },
          }),
        )
      }
      pipelineAttempt += 1
      if (pipelineAttempt === 1) {
        return Promise.resolve(
          new Response(JSON.stringify({ invalid_payload: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'X-Request-ID': 'req-malformed-200-ui' },
          }),
        )
      }
      return Promise.resolve(
        new Response(JSON.stringify(buildOperationsPipelineFixture('healthy')), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'X-Request-ID': 'req-recovered-200' },
        }),
      )
    })
    const httpApi = validatedOperations(createHttpOperationsApi('http://localhost:8000', fetchMock as unknown as typeof fetch))

    mountEngineering(httpApi, 'real')
    expect(await screen.findByText('Pipeline operations could not be loaded')).toBeInTheDocument()
    expect(screen.getByText('Request ID req-malformed-200-ui')).toBeInTheDocument()

    // Targeted retry refreshes ONLY /pipeline (since /health already succeeded) and recovers cleanly.
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('region', { name: 'Publication & attribution' })).toBeInTheDocument()
    expect(pipelineAttempt).toBe(2)
    expect(healthAttempt).toBe(1)

    // Manual Refresh button in header triggers a fresh load of both /health and /pipeline.
    await user.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => {
      expect(pipelineAttempt).toBe(3)
      expect(healthAttempt).toBe(2)
    })
  })

  test('integrates Workspace Evidence Inspector across scope, publication, orchestration, and run items in mock mode', async () => {
    const user = userEvent.setup()
    mountEngineering(fixture('active_run_held'), 'mock')

    await screen.findByRole('region', { name: 'Publication & attribution' })
    await user.click(screen.getByRole('button', { name: 'Workspace evidence' }))

    const dialog = await screen.findByRole('dialog', { name: 'Evidence' })
    expect(within(dialog).getByRole('heading', { level: 2, name: 'Data Engineering Studio' })).toBeInTheDocument()
    expect(within(dialog).getByText('Synthetic data from the built-in mock API')).toBeInTheDocument()
    expect(within(dialog).getByText(/GET \/api\/v1\/operations\/pipeline/)).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Close evidence panel' }))

    // Select Run #1 and open its Evidence Panel.
    const runsPanel = screen.getByRole('region', { name: 'Pipeline runs' })
    await user.click(within(runsPanel).getByRole('link', { name: /Run #1/ }))
    const inspector = screen.getByRole('region', { name: 'Run inspector' })
    await user.click(within(inspector).getByRole('button', { name: 'Inspect evidence' }))

    const runDialog = await screen.findByRole('dialog', { name: 'Evidence' })
    expect(within(runDialog).getByRole('heading', { level: 2, name: 'Run #1' })).toBeInTheDocument()
    expect(within(runDialog).getByText('Current observed publication')).toBeInTheDocument()
  })

  test('handles independent missing publication and failed DB probe scenarios honestly', async () => {
    const r1 = mountEngineering(fixture('not_ready_missing_publication'), 'real')
    const pub1 = await screen.findByRole('region', { name: 'Publication & attribution' })
    expect(within(pub1).getAllByText(/No published dataset/).length).toBeGreaterThan(0)
    // Orchestration ledger is still observed with 1 run even though publication is missing!
    const runs1 = screen.getByRole('region', { name: 'Pipeline runs' })
    expect(within(within(runs1).getByRole('list', { name: 'Pipeline runs' })).getAllByRole('listitem')).toHaveLength(1)
    r1.unmount()

    const r2 = mountEngineering(fixture('not_ready_db_failed'), 'real')
    const pub2 = await screen.findByRole('region', { name: 'Publication & attribution' })
    expect(within(pub2).getByText('Unknown')).toBeInTheDocument()
    expect(within(pub2).getByText(/database probe failed/i)).toBeInTheDocument()
    const orch2 = screen.getByRole('region', { name: 'Recent orchestration window' })
    expect(within(orch2).getAllByText(/Database unreachable/).length).toBeGreaterThan(0)
    expect(within(orch2).getByText(/\(unreachable\)/)).toBeInTheDocument()
    r2.unmount()

    // Ensure network failure also shows honest retryable unavailable state.
    const netFailApi = validatedOperations({
      getHealth: () => Promise.reject(new ApiError(0, 'NETWORK_ERROR', 'Cannot reach API.')),
      getPipeline: () => Promise.reject(new ApiError(0, 'NETWORK_ERROR', 'Cannot reach API.')),
    })
    const r3 = mountEngineering(netFailApi, 'real')
    expect(await screen.findByText('Pipeline operations could not be loaded')).toBeInTheDocument()
    expect(screen.getByText(/could not be reached/i)).toBeInTheDocument()
    r3.unmount()
  })

  test('handles attributed run inside 50-run window but outside newest 10 returned runs honestly', async () => {
    const pipe: OperationsPipeline = buildOperationsPipelineFixture('window_truncated_outside_window')
    // Make run #15 attributed (inside 50-run window, outside newest 10 runs #60..#51).
    pipe.orchestration.current_publication = {
      attribution: 'attributed',
      run_id: 15,
      dataset_version: pipe.publication.dataset_version,
      published_at: pipe.publication.published_at,
    }
    const api = validatedOperations({
      getHealth: () => Promise.resolve(buildOperationsHealthFixture('window_truncated_outside_window')),
      getPipeline: () => Promise.resolve(pipe),
    })

    const user = userEvent.setup()
    mountEngineering(api, 'real')
    const pubPanel = await screen.findByRole('region', { name: 'Publication & attribution' })
    expect(within(pubPanel).getByText(/Run #15 is inside the 50-run recent window but outside the newest 10 returned runs/)).toBeInTheDocument()

    await user.click(within(pubPanel).getByRole('button', { name: 'Check Run #15' }))
    const inspector = screen.getByRole('region', { name: 'Run inspector' })
    expect(within(inspector).getByText('Run #15 is outside the returned runs')).toBeInTheDocument()
  })

  test('displays microsecond publication mismatch between /health and /pipeline without suppressing pipeline evidence, then converges on manual refresh', async () => {
    const user = userEvent.setup()
    let converged = false
    const driftedHealth = buildOperationsHealthFixture('split_responses_drifted')
    const driftedPipeline = buildOperationsPipelineFixture('split_responses_drifted')
    const convergedHealth = buildOperationsHealthFixture('healthy')
    const convergedPipeline = buildOperationsPipelineFixture('healthy')

    const getHealth = vi.fn(() => Promise.resolve(converged ? convergedHealth : driftedHealth))
    const getPipeline = vi.fn(() => Promise.resolve(converged ? convergedPipeline : driftedPipeline))
    const api = validatedOperations({ getHealth, getPipeline })

    mountEngineering(api, 'real')

    // 1. Mismatch alert renders both exact microsecond timestamps and both independent observed_at instants.
    const alert = await screen.findByRole('alert', { name: 'Cross-endpoint publication comparison' })
    expect(within(alert).getByText(/Publication mismatch between \/health and \/pipeline \(published_at\)/)).toBeInTheDocument()
    expect(within(alert).getByText(driftedHealth.publication.published_at!)).toBeInTheDocument()
    expect(within(alert).getByText(driftedPipeline.publication.published_at!)).toBeInTheDocument()
    expect(within(alert).getByText(driftedHealth.publication.observed_at)).toBeInTheDocument()
    expect(within(alert).getByText(driftedPipeline.publication.observed_at)).toBeInTheDocument()
    expect(within(alert).getAllByText(driftedHealth.publication.dataset_version!).length).toBe(2)

    // Valid pipeline evidence remains fully visible and inspectable (never suppressed).
    const runsPanel = screen.getByRole('region', { name: 'Pipeline runs' })
    expect(within(runsPanel).getByRole('link', { name: /Run #2/ })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Historical dbt build evidence' })).toBeInTheDocument()

    // Evidence Inspector also records the mismatch and both endpoints.
    await user.click(screen.getByRole('button', { name: 'Workspace evidence' }))
    const dialog = await screen.findByRole('dialog', { name: 'Evidence' })
    expect(within(dialog).getByText(/Mismatch \(published_at\)/)).toBeInTheDocument()
    expect(within(dialog).getByText(/GET \/api\/v1\/operations\/health\s+\(answered\)/)).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Close evidence panel' }))

    // 2. Converge both endpoints and trigger manual Refresh both -> alert disappears and matching banner shows.
    converged = true
    await user.click(within(alert).getByRole('button', { name: 'Refresh both' }))

    const matched = await screen.findByRole('status', { name: 'Cross-endpoint publication comparison' })
    expect(within(matched).getByText('Matching publication across /health and /pipeline')).toBeInTheDocument()
    expect(within(matched).getByText(convergedPipeline.publication.dataset_version!)).toBeInTheDocument()
    expect(within(matched).getByText(convergedPipeline.publication.published_at!)).toBeInTheDocument()
    expect(screen.queryByRole('alert', { name: 'Cross-endpoint publication comparison' })).not.toBeInTheDocument()
    expect(getHealth).toHaveBeenCalledTimes(2)
    expect(getPipeline).toHaveBeenCalledTimes(2)
  })

  test('detects dataset_version mismatch across /health and /pipeline with exact versions', async () => {
    const healthDiff = buildOperationsHealthFixture('healthy')
    const pipelineDiff = buildOperationsPipelineFixture('publication_changed')
    const api = validatedOperations({
      getHealth: () => Promise.resolve(healthDiff),
      getPipeline: () => Promise.resolve(pipelineDiff),
    })

    mountEngineering(api, 'real')
    const alert = await screen.findByRole('alert', { name: 'Cross-endpoint publication comparison' })
    expect(within(alert).getByText(/Publication mismatch between \/health and \/pipeline \(dataset_version\)/)).toBeInTheDocument()
    expect(within(alert).getByText(healthDiff.publication.dataset_version!)).toBeInTheDocument()
    expect(within(alert).getByText(pipelineDiff.publication.dataset_version!)).toBeInTheDocument()
    // Pipeline evidence remains visible.
    expect(screen.getByRole('region', { name: 'Pipeline runs' })).toBeInTheDocument()
  })

  test('isolates /health failure without suppressing valid pipeline evidence and converges via targeted Retry health', async () => {
    const user = userEvent.setup()
    let healthDown = true
    const getHealth = vi.fn(() =>
      healthDown
        ? Promise.reject(new ApiError(500, 'INTERNAL_ERROR', 'Health probe failed.', 'req-health-500'))
        : Promise.resolve(buildOperationsHealthFixture('healthy')),
    )
    const getPipeline = vi.fn(() => Promise.resolve(buildOperationsPipelineFixture('healthy')))
    const api = validatedOperations({ getHealth, getPipeline })

    mountEngineering(api, 'real')

    // Pipeline workspace renders completely while /health error is surfaced calmly as unknown comparison.
    const pubPanel = await screen.findByRole('region', { name: 'Publication & attribution' })
    expect(within(pubPanel).getByText('Observed')).toBeInTheDocument()
    const runsPanel = screen.getByRole('region', { name: 'Pipeline runs' })
    expect(within(runsPanel).getByRole('link', { name: /Run #1/ })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Historical dbt build evidence' })).toBeInTheDocument()

    const cmp = await screen.findByRole('status', { name: 'Cross-endpoint publication comparison' })
    expect(within(cmp).getByText(/Cross-endpoint publication comparison is unknown \(\/health unavailable\)/)).toBeInTheDocument()
    expect(within(cmp).getByText(/Health probe failed\. \(INTERNAL_ERROR\)/)).toBeInTheDocument()
    expect(within(cmp).getByText(/Request ID req-health-500/)).toBeInTheDocument()

    // Targeted Retry health reloads ONLY /health and converges to matching publication without refetching /pipeline.
    healthDown = false
    await user.click(within(cmp).getByRole('button', { name: 'Retry health' }))

    await waitFor(() =>
      expect(
        within(screen.getByRole('status', { name: 'Cross-endpoint publication comparison' })).getByText(
          'Matching publication across /health and /pipeline',
        ),
      ).toBeInTheDocument(),
    )
    expect(getHealth).toHaveBeenCalledTimes(2)
    expect(getPipeline).toHaveBeenCalledTimes(1)
  })

  test('reports unknown cross-endpoint comparison honestly when publication is missing or unobserved', async () => {
    const pipe = buildOperationsPipelineFixture('not_ready_missing_publication')
    const health = buildOperationsHealthFixture('not_ready_missing_publication')
    mountEngineering(fixture('not_ready_missing_publication'), 'real')

    const cmp = await screen.findByRole('status', { name: 'Cross-endpoint publication comparison' })
    expect(within(cmp).getByText('Cross-endpoint publication comparison is unknown.')).toBeInTheDocument()
    expect(within(cmp).getByText(/did not observe a published dataset identity/i)).toBeInTheDocument()
    expect(within(cmp).getAllByText(health.publication.observed_at).length).toBeGreaterThan(0)
    expect(within(cmp).getAllByText(pipe.publication.observed_at).length).toBeGreaterThan(0)
    expect(screen.queryByRole('alert', { name: 'Cross-endpoint publication comparison' })).not.toBeInTheDocument()
  })

  test('preserves keyboard focus across Retry health, Refresh both, pipeline retry, and Run Inspector Close without stealing focus on ordinary loads', async () => {
    const user = userEvent.setup()

    // 1. Ordinary load does NOT steal focus from an unrelated element.
    const outside = document.createElement('button')
    outside.textContent = 'Outside control'
    document.body.appendChild(outside)
    outside.focus()
    expect(document.activeElement).toBe(outside)

    let healthMode: 'fail' | 'mismatch' | 'match' = 'fail'
    const getHealth = vi.fn(() =>
      healthMode === 'fail'
        ? Promise.reject(new ApiError(500, 'INTERNAL_ERROR', 'Health unavailable.', 'req-f1'))
        : Promise.resolve(
            buildOperationsHealthFixture(healthMode === 'mismatch' ? 'publication_changed' : 'active_run_held'),
          ),
    )
    const getPipeline = vi.fn(() => Promise.resolve(buildOperationsPipelineFixture('active_run_held')))
    const r1 = mountEngineering(validatedOperations({ getHealth, getPipeline }), 'real')
    await screen.findByRole('region', { name: 'Pipeline runs' })
    expect(document.activeElement).toBe(outside)
    outside.remove()

    // 2. Retry health keeps focus on the stable comparison region (never document.body).
    healthMode = 'mismatch'
    const cmpBanner = screen.getByRole('status', { name: 'Cross-endpoint publication comparison' })
    const retryHealthBtn = within(cmpBanner).getByRole('button', { name: 'Retry health' })
    retryHealthBtn.focus()
    await user.click(retryHealthBtn)
    const mismatchAlert = await screen.findByRole('alert', { name: 'Cross-endpoint publication comparison' })
    expect(document.activeElement).not.toBe(document.body)
    expect(document.activeElement).toBe(mismatchAlert)

    // 3. Refresh both moves focus to the always-mounted header Refresh button before unmounting the alert.
    healthMode = 'match'
    const refreshBothBtn = within(mismatchAlert).getByRole('button', { name: 'Refresh both' })
    refreshBothBtn.focus()
    await user.click(refreshBothBtn)
    await screen.findByRole('status', { name: 'Cross-endpoint publication comparison' })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Refresh' }))

    // 4. Closing Run Inspector returns focus directly to that run's link in Pipeline runs.
    const runsPanel = screen.getByRole('region', { name: 'Pipeline runs' })
    await user.click(within(runsPanel).getByRole('link', { name: /Run #2/ }))
    const inspector = await screen.findByRole('region', { name: 'Run inspector' })
    const closeBtn = within(inspector).getByRole('button', { name: 'Close' })
    closeBtn.focus()
    await user.click(closeBtn)
    await waitFor(() => expect(screen.getByText('Select a pipeline run')).toBeInTheDocument())
    expect(document.activeElement).toBe(within(runsPanel).getByRole('link', { name: /Run #2/ }))
    r1.unmount()

    // 5. Pipeline error Try again moves focus to the always-mounted header Refresh button.
    let pipeFail = true
    const r2 = mountEngineering(
      validatedOperations({
        getHealth: () => Promise.resolve(buildOperationsHealthFixture('healthy')),
        getPipeline: () =>
          pipeFail
            ? Promise.reject(new ApiError(500, 'INTERNAL_ERROR', 'Pipeline error.', 'req-p500'))
            : Promise.resolve(buildOperationsPipelineFixture('healthy')),
      }),
      'real',
    )
    const tryAgainBtn = await screen.findByRole('button', { name: 'Try again' })
    pipeFail = false
    tryAgainBtn.focus()
    await user.click(tryAgainBtn)
    await screen.findByRole('region', { name: 'Pipeline runs' })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Refresh' }))
    r2.unmount()
  })

  test('preserves keyboard focus across all Clear filters controls and hidden-run Run Inspector Close fallback', async () => {
    const user = userEvent.setup()
    mountEngineering(fixture('active_run_held'), 'real')

    const runsPanel = await screen.findByRole('region', { name: 'Pipeline runs' })
    const stateSelect = within(runsPanel).getByRole('combobox', { name: 'State' })
    const sourceSelect = within(runsPanel).getByRole('combobox', { name: 'Source' })

    // 1. Run-list header Clear filters -> moves focus to State select, clears URL filters, keeps selection state.
    await user.selectOptions(stateSelect, 'failed')
    expect(window.location.hash).toBe('#engineering?state=failed')
    const headerClearBtn = within(runsPanel).getByRole('button', { name: 'Clear filters' })
    headerClearBtn.focus()
    await user.click(headerClearBtn)
    expect(window.location.hash).toBe('#engineering')
    expect(within(runsPanel).queryByRole('button', { name: 'Clear filters' })).not.toBeInTheDocument()
    expect(document.activeElement).toBe(stateSelect)
    expect(document.activeElement).not.toBe(document.body)

    // 2. Filtered empty-state Clear filters -> moves focus to State select and restores runs.
    await user.selectOptions(stateSelect, 'failed')
    await user.selectOptions(sourceSelect, 'olist')
    expect(window.location.hash).toBe('#engineering?state=failed&source=olist')
    expect(within(runsPanel).getByText('No returned runs match these filters')).toBeInTheDocument()
    const clearButtons = within(runsPanel).getAllByRole('button', { name: 'Clear filters' })
    expect(clearButtons).toHaveLength(2)
    const emptyStateClearBtn = clearButtons[1]
    emptyStateClearBtn.focus()
    await user.click(emptyStateClearBtn)
    expect(window.location.hash).toBe('#engineering')
    expect(within(within(runsPanel).getByRole('list', { name: 'Pipeline runs' })).getAllByRole('listitem')).toHaveLength(6)
    expect(document.activeElement).toBe(stateSelect)
    expect(document.activeElement).not.toBe(document.body)

    // 3. Selected-run inspector hidden-by-filter Clear filters -> moves focus to State select while preserving run selection.
    await user.click(within(runsPanel).getByRole('link', { name: /Run #2/ }))
    expect(window.location.hash).toBe('#engineering?run=2')
    await user.selectOptions(stateSelect, 'failed')
    await user.selectOptions(sourceSelect, 'olist')
    expect(window.location.hash).toBe('#engineering?state=failed&source=olist&run=2')

    const inspector = screen.getByRole('region', { name: 'Run inspector' })
    expect(within(inspector).getByText(/Run #2 is hidden by the active run filters/)).toBeInTheDocument()
    const inspectorClearBtn = within(inspector).getByRole('button', { name: 'Clear filters' })
    inspectorClearBtn.focus()
    await user.click(inspectorClearBtn)
    expect(window.location.hash).toBe('#engineering?run=2')
    expect(within(inspector).getByRole('heading', { level: 2, name: 'Run #2' })).toBeInTheDocument()
    expect(within(inspector).queryByText(/hidden by the active run filters/)).not.toBeInTheDocument()
    expect(document.activeElement).toBe(stateSelect)
    expect(document.activeElement).not.toBe(document.body)

    // 4. Closing Run Inspector when the selected run is hidden by a filter falls back to the empty Run inspector region.
    await user.selectOptions(stateSelect, 'succeeded')
    expect(window.location.hash).toBe('#engineering?state=succeeded&run=2')
    expect(within(runsPanel).queryByRole('link', { name: /Run #2/ })).not.toBeInTheDocument()
    expect(within(within(runsPanel).getByRole('list', { name: 'Pipeline runs' })).getAllByRole('listitem').length).toBeGreaterThan(0)
    const hiddenInspector = screen.getByRole('region', { name: 'Run inspector' })
    const closeBtn = within(hiddenInspector).getByRole('button', { name: 'Close' })
    closeBtn.focus()
    await user.click(closeBtn)
    await waitFor(() => expect(screen.getByText('Select a pipeline run')).toBeInTheDocument())
    expect(window.location.hash).toBe('#engineering?state=succeeded')
    const emptyInspector = screen.getByRole('region', { name: 'Run inspector' })
    expect(document.activeElement).toBe(emptyInspector)
    expect(document.activeElement).not.toBe(document.body)
  })
})

describe('Engineering request deadline (DP8-07)', () => {
  afterEach(() => { vi.useRealTimers() })

  test('a stalled /health times out beside valid /pipeline evidence, and Retry health recovers without refetching /pipeline', async () => {
    vi.useFakeTimers()
    const timers = trackDeadlineTimers()
    let stall = true
    const f = vi.fn((url: string) => {
      if (url.endsWith('/health')) return stall ? new Promise<Response>(() => {}) : Promise.resolve(new Response(JSON.stringify(buildOperationsHealthFixture('healthy')), { status: 200 }))
      return Promise.resolve(new Response(JSON.stringify(buildOperationsPipelineFixture('healthy')), { status: 200 }))
    })
    mountEngineering(validatedOperations(createHttpOperationsApi('http://x', f as unknown as typeof fetch)), 'real')
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })

    expect(within(screen.getByRole('region', { name: 'Pipeline runs' })).getByRole('link', { name: /Run #1/ })).toBeInTheDocument()
    const cmp = screen.getByRole('status', { name: 'Cross-endpoint publication comparison' })
    expect(within(cmp).getByText(/did not respond within 30 seconds/)).toBeInTheDocument()
    expect(within(cmp).getByText(/\(REQUEST_TIMEOUT\)/)).toBeInTheDocument()

    stall = false
    fireEvent.click(within(cmp).getByRole('button', { name: 'Retry health' }))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(within(screen.getByRole('status', { name: 'Cross-endpoint publication comparison' })).getByText('Matching publication across /health and /pipeline')).toBeInTheDocument()
    expect(f.mock.calls.filter(([u]) => u.endsWith('/pipeline'))).toHaveLength(1)
    expect(timers.pending()).toBe(0)
  })
})
