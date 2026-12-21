import { LazyMotion } from 'motion/react'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import App from './App'
import { validatedCatalog } from './api/catalog-validate'
import type { CopilotApi } from './api/copilot-types'
import { createHttpOperationsApi } from './api/http'
import { validatedLab } from './api/lab-validate'
import type { OperationsApi, OperationsHealth, OperationsPipeline, OperationsTransport } from './api/operations-types'
import { validatedOperations } from './api/operations-validate'
import { validatedQuality } from './api/quality-validate'
import { validated } from './api/validate'
import { createMockApi } from './mock/api'
import { createMockCatalogApi } from './mock/catalog'
import { createFixtureCopilotApi } from './mock/copilot'
import { createMockLabApi } from './mock/lab'
import {
  buildOperationsHealthFixture,
  buildOperationsPipelineFixture,
  createMockOperationsApi,
  type OperationsScenario,
} from './mock/operations'
import { createMockQualityApi } from './mock/quality'
import features from './motion-features'

const deferred = <T,>() => {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function mountApp(
  opts: { operations?: OperationsApi; copilot?: CopilotApi; mode?: 'mock' | 'real'; scenario?: OperationsScenario } = {},
) {
  const ops =
    'operations' in opts
      ? opts.operations
      : validatedOperations(createMockOperationsApi(opts.scenario ?? 'active_run_held', { latency: 0 }))
  return render(
    <LazyMotion features={features}>
      <App
        api={validated(createMockApi(undefined, { latency: 0 }))}
        lab={validatedLab(createMockLabApi(undefined, { latency: 0 }))}
        catalog={validatedCatalog(createMockCatalogApi(undefined, { latency: 0 }))}
        quality={validatedQuality(createMockQualityApi('retained', { latency: 0 }))}
        operations={ops}
        copilot={opts.copilot}
        mode={opts.mode ?? 'mock'}
      />
    </LazyMotion>,
  )
}

beforeEach(() => {
  window.history.replaceState(null, '', '#overview')
})

afterEach(() => {
  window.history.replaceState(null, '', '#')
  vi.restoreAllMocks()
})

describe('DP-UX.10 Phase 5 — Horizon Shell, lazy routing, and Operations integration', () => {
  test('makes zero Operations requests before route activation, then loads health-only on Monitoring and health+pipeline on Engineering', async () => {
    const user = userEvent.setup()
    const getHealth = vi.fn(() => Promise.resolve(buildOperationsHealthFixture('active_run_held')))
    const getPipeline = vi.fn(() => Promise.resolve(buildOperationsPipelineFixture('active_run_held')))
    const ops = validatedOperations({ getHealth, getPipeline })

    mountApp({ operations: ops, mode: 'mock' })
    await screen.findByText('Home furnishings')

    // Zero Operations calls while on Overview or Catalog.
    expect(getHealth).not.toHaveBeenCalled()
    expect(getPipeline).not.toHaveBeenCalled()

    const nav = screen.getByRole('navigation', { name: 'Primary' })
    await user.click(within(nav).getByRole('link', { name: /Catalog/ }))
    await screen.findByRole('heading', { level: 1, name: 'Data Catalog' })
    expect(getHealth).not.toHaveBeenCalled()
    expect(getPipeline).not.toHaveBeenCalled()

    // Navigate to Monitoring via sidebar -> loads ONLY /health.
    await user.click(within(nav).getByRole('link', { name: /Monitoring/ }))
    await screen.findByRole('heading', { level: 1, name: 'System Monitoring' })
    expect(document.title).toBe('System Monitoring · DataPilot')
    expect(within(nav).getByRole('link', { name: /Monitoring/ })).toHaveAttribute('aria-current', 'page')
    await screen.findByRole('region', { name: 'System readiness' })
    expect(getHealth).toHaveBeenCalledTimes(1)
    expect(getPipeline).toHaveBeenCalledTimes(0)

    // Navigate to Engineering via Command Palette -> loads both /health and /pipeline.
    await user.keyboard('{Control>}k{/Control}')
    const dialog = document.querySelector<HTMLDialogElement>('dialog[aria-label="Command menu"]')!
    const input = within(dialog).getByRole('combobox', { name: 'Search commands and workspaces' })
    await user.type(input, 'Engineering')
    await user.keyboard('{Enter}')

    await screen.findByRole('heading', { level: 1, name: 'Data Engineering Studio' })
    expect(document.title).toBe('Data Engineering Studio · DataPilot')
    expect(within(nav).getByRole('link', { name: /Engineering/ })).toHaveAttribute('aria-current', 'page')
    await screen.findByRole('region', { name: 'Pipeline runs' })
    expect(getHealth).toHaveBeenCalledTimes(2)
    expect(getPipeline).toHaveBeenCalledTimes(1)
  })

  test('navigates from Monitoring deep links into Engineering with exact filters/selection and clarifies 50-run totals vs newest-10 filter scope', async () => {
    const user = userEvent.setup()
    window.history.replaceState(null, '', '#monitoring')
    mountApp({ scenario: 'active_run_held', mode: 'mock' })

    const pipePanel = await screen.findByRole('region', { name: 'Pipeline monitoring' })
    expect(
      within(pipePanel).getByText(/Totals cover up to 50 recent runs; selecting a state opens Engineering filtered to the newest 10 returned runs/),
    ).toBeInTheDocument()

    // Follow active-run deep link (#engineering?run=6) from Monitoring into Engineering.
    const activeRunLink = within(pipePanel).getByRole('link', { name: 'Inspect Run #6 in Engineering' })
    expect(activeRunLink).toHaveAttribute('href', '#engineering?run=6')
    await user.click(activeRunLink)

    expect(await screen.findByRole('heading', { level: 1, name: 'Data Engineering Studio' })).toBeInTheDocument()
    const inspector = await screen.findByRole('region', { name: 'Run inspector' })
    expect(within(inspector).getByRole('heading', { level: 2, name: 'Run #6' })).toBeInTheDocument()
    expect(window.location.hash).toBe('#engineering?run=6')

    // Navigate back to Monitoring, then follow Failed state link (#engineering?state=failed).
    const nav = screen.getByRole('navigation', { name: 'Primary' })
    await user.click(within(nav).getByRole('link', { name: /Monitoring/ }))
    const pipePanelAgain = await screen.findByRole('region', { name: 'Pipeline monitoring' })
    await user.click(within(pipePanelAgain).getByRole('link', { name: /Failed/ }))

    const runsPanel = await screen.findByRole('region', { name: 'Pipeline runs' })
    expect(window.location.hash).toBe('#engineering?state=failed')
    expect(within(runsPanel).getByText(/Showing 1 matching of 6 returned runs/)).toBeInTheDocument()
    expect(within(runsPanel).getByText(/Recent-window totals cover up to 50 runs, while state and source filters narrow only the newest 10 returned runs/)).toBeInTheDocument()
  })

  test('verifies Monitoring cross-workspace links to Catalog, Quality, Forecasting Lab, and Copilot', async () => {
    const user = userEvent.setup()
    window.history.replaceState(null, '', '#monitoring')
    mountApp({ scenario: 'healthy', mode: 'mock' })

    const compPanel = await screen.findByRole('region', { name: 'Component health' })
    expect(within(compPanel).getByRole('link', { name: 'Open Catalog' })).toHaveAttribute('href', '#catalog')
    expect(within(compPanel).getByRole('link', { name: 'Open Quality Center' })).toHaveAttribute('href', '#quality')
    expect(within(compPanel).getByRole('link', { name: 'Open Lab' })).toHaveAttribute('href', '#forecasting')
    expect(within(compPanel).getByRole('link', { name: 'Open Copilot' })).toHaveAttribute('href', '#copilot')

    // Click through to Quality Center and verify route activates cleanly.
    await user.click(within(compPanel).getByRole('link', { name: 'Open Quality Center' }))
    expect(await screen.findByRole('heading', { level: 1, name: 'Data Quality Center' })).toBeInTheDocument()
    expect(document.title).toBe('Data Quality Center · DataPilot')
  })

  test('cancels in-flight Operations requests when switching away from Engineering or Monitoring', async () => {
    const user = userEvent.setup()
    const hDeferred = deferred<OperationsHealth>()
    const pDeferred = deferred<OperationsPipeline>()
    const healthSignals: AbortSignal[] = []
    const pipelineSignals: AbortSignal[] = []

    const transport: OperationsTransport = {
      getHealth: (signal) => {
        if (signal) healthSignals.push(signal)
        return hDeferred.promise
      },
      getPipeline: (signal) => {
        if (signal) pipelineSignals.push(signal)
        return pDeferred.promise
      },
    }

    window.history.replaceState(null, '', '#engineering')
    mountApp({ operations: validatedOperations(transport), mode: 'real' })

    expect(await screen.findByRole('status', { name: 'Loading pipeline operations' })).toBeInTheDocument()
    expect(healthSignals[0]?.aborted).toBe(false)
    expect(pipelineSignals[0]?.aborted).toBe(false)

    // Switch away to Overview before Operations requests settle -> both signals must abort.
    const nav = screen.getByRole('navigation', { name: 'Primary' })
    await user.click(within(nav).getByRole('link', { name: /Executive overview/ }))
    expect(await screen.findByText('Home furnishings')).toBeInTheDocument()

    expect(healthSignals[0]?.aborted).toBe(true)
    expect(pipelineSignals[0]?.aborted).toBe(true)

    // Late resolution after route transition is harmlessly dropped.
    await act(async () => {
      hDeferred.resolve(buildOperationsHealthFixture('healthy'))
      pDeferred.resolve(buildOperationsPipelineFixture('healthy'))
      await Promise.resolve()
    })
    expect(document.title).toBe('Executive overview · DataPilot')
  })

  test('registers and cleans up Evidence Inspector state cleanly across Monitoring, Engineering, and Overview transitions', async () => {
    const user = userEvent.setup()
    window.history.replaceState(null, '', '#monitoring')
    mountApp({ scenario: 'healthy', mode: 'mock' })

    // Open Evidence Panel on Monitoring for Forecasting Lab subsystem.
    const compPanel = await screen.findByRole('region', { name: 'Component health' })
    await user.click(within(compPanel).getByRole('button', { name: 'Inspect evidence for Forecasting Lab' }))
    const monDialog = await screen.findByRole('dialog', { name: 'Evidence' })
    expect(within(monDialog).getByRole('heading', { level: 2, name: 'Forecasting Lab' })).toBeInTheDocument()
    await user.click(within(monDialog).getByRole('button', { name: 'Close evidence panel' }))

    // Switch to Engineering -> Monitoring evidence is cleared and Engineering scope registers cleanly.
    const nav = screen.getByRole('navigation', { name: 'Primary' })
    await user.click(within(nav).getByRole('link', { name: /Engineering/ }))
    await screen.findByRole('region', { name: 'Pipeline runs' })
    await user.click(await screen.findByRole('button', { name: 'Show evidence panel' }))
    const engDialog = await screen.findByRole('dialog', { name: 'Evidence' })
    expect(within(engDialog).getByRole('heading', { level: 2, name: 'Data Engineering Studio' })).toBeInTheDocument()
    expect(within(engDialog).queryByRole('heading', { level: 2, name: 'Forecasting Lab' })).not.toBeInTheDocument()
    await user.click(within(engDialog).getByRole('button', { name: 'Close evidence panel' }))

    // Switch to Overview -> Operations evidence is cleared and Overview scope is shown.
    await user.click(within(nav).getByRole('link', { name: /Executive overview/ }))
    await screen.findByText('Home furnishings')
    await user.click(await screen.findByRole('button', { name: 'Show evidence panel' }))
    const ovDialog = await screen.findByRole('dialog', { name: 'Evidence' })
    expect(within(ovDialog).getByRole('heading', { level: 2, name: 'Executive overview' })).toBeInTheDocument()
  })

  test('preserves real-mode isolation on 404 without fixture fallback or confirmed server-startup claims', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ detail: 'Not Found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json', 'X-Request-ID': 'req-real-404-generic' },
        }),
      ),
    )
    const realOps = validatedOperations(createHttpOperationsApi('http://real-api.test', fetchMock as unknown as typeof fetch))

    window.history.replaceState(null, '', '#monitoring')
    mountApp({ operations: realOps, mode: 'real' })

    expect(await screen.findByText('Operations routes are disabled or unavailable')).toBeInTheDocument()
    expect(screen.getByText(/404 NOT_FOUND for \/api\/v1\/operations\/health/)).toBeInTheDocument()
    expect(screen.getByText(/routes may be disabled, request headers may have been refused, or the route may not exist on this server/i)).toBeInTheDocument()
    expect(screen.getByText('Request ID req-real-404-generic')).toBeInTheDocument()
    expect(screen.queryByText(/Fixture/)).not.toBeInTheDocument()
    expect(screen.queryByText(/unreachable/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/disabled by default on the API server/i)).not.toBeInTheDocument()

    // Ensure no fixture runs or readiness cards leaked.
    expect(screen.queryByRole('region', { name: 'System readiness' })).not.toBeInTheDocument()
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
  })

  test('distinguishes unconnected AI Copilot from synthetic fixture replay in sidebar and Command Palette', async () => {
    const user = userEvent.setup()

    // 1. Default (no Copilot client connected): Not connected (never Planned).
    const r1 = mountApp({ mode: 'real' })
    const nav1 = await screen.findByRole('navigation', { name: 'Primary' })
    const copLink1 = within(nav1).getByRole('link', { name: /AI Copilot/ })
    expect(copLink1).toHaveTextContent('Not connected')
    expect(copLink1).not.toHaveTextContent('Planned')

    await user.keyboard('{Control>}k{/Control}')
    const dlg1 = document.querySelector<HTMLDialogElement>('dialog[aria-label="Command menu"]')!
    expect(within(dlg1).getByRole('option', { name: /AI Copilot/ })).toHaveTextContent('Not connected')
    expect(within(dlg1).getByRole('option', { name: /AI Copilot/ })).not.toHaveTextContent('Planned')
    await user.keyboard('{Escape}')
    r1.unmount()

    // 2. Fixture replay connected (?copilot=fixture): Fixture in sidebar and Fixture replay in Command Palette.
    const r2 = mountApp({ mode: 'mock', copilot: createFixtureCopilotApi({ latency: 0 }) })
    const nav2 = await screen.findByRole('navigation', { name: 'Primary' })
    const copLink2 = within(nav2).getByRole('link', { name: /AI Copilot/ })
    expect(copLink2).toHaveTextContent('Fixture')
    expect(copLink2).not.toHaveTextContent('Planned')
    expect(copLink2).not.toHaveTextContent('Not connected')

    await user.keyboard('{Control>}k{/Control}')
    const dlg2 = document.querySelector<HTMLDialogElement>('dialog[aria-label="Command menu"]')!
    expect(within(dlg2).getByRole('option', { name: /AI Copilot/ })).toHaveTextContent('Fixture replay')
    expect(within(dlg2).getByRole('option', { name: /AI Copilot/ })).not.toHaveTextContent('Planned')
    await user.keyboard('{Escape}')
    r2.unmount()
  })
})
