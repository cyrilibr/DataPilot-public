import { LazyMotion } from 'motion/react'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import App from './App'
import { validatedCatalog } from './api/catalog-validate'
import { ApiError } from './api/errors'
import { validatedLab } from './api/lab-validate'
import type { QualityApi, QualityCheckDetail, QualityCheckList, QualityEvidence, QualityTransport } from './api/quality-types'
import { validatedQuality } from './api/quality-validate'
import { validated } from './api/validate'
import { EvidencePanel } from './components/EvidencePanel'
import { Quality } from './components/Quality'
import { AVAILABILITY_LABELS } from './lib/qualityLabels'
import { createMockApi } from './mock/api'
import { createMockCatalogApi } from './mock/catalog'
import { createMockLabApi } from './mock/lab'
import { QUALITY_FIXTURE, createMockQualityApi, type QualityScenario } from './mock/quality'
import features from './motion-features'
import { EvidenceProvider } from './state/evidence'

const fixture = (scenario: QualityScenario = 'retained', latency = 0): QualityApi =>
  validatedQuality(createMockQualityApi(scenario, { latency }))

function mountQuality(api?: QualityApi, mode: 'mock' | 'real' = 'mock') {
  return render(
    <LazyMotion features={features}>
      <EvidenceProvider>
        <main id="main" tabIndex={-1}>
          <Quality api={api} mode={mode} />
        </main>
        <EvidencePanel />
      </EvidenceProvider>
    </LazyMotion>,
  )
}

beforeEach(() => {
  window.history.replaceState(null, '', '#quality')
})

afterEach(() => {
  window.history.replaceState(null, '', '#')
})

describe('Data Quality Center workspace integration', () => {
  test('renders an honest unconnected state when no QualityApi is provided', () => {
    mountQuality(undefined, 'real')
    expect(screen.getByText('Data Quality Center is not connected')).toBeInTheDocument()
  })

  test('displays fixture provenance in mock mode and omits fixture labels in real mode', async () => {
    const user = userEvent.setup()
    const { unmount } = mountQuality(fixture('retained'), 'mock')
    expect(await screen.findByRole('heading', { level: 1, name: 'Data Quality Center' })).toBeInTheDocument()
    const pub = await screen.findByRole('region', { name: 'Publication evidence' })
    expect(within(pub).getByText('Fixture only: synthetic execution evidence')).toBeInTheDocument()
    await user.click(within(pub).getByText('About this fixture'))
    expect(within(pub).getByText(new RegExp(QUALITY_FIXTURE.source_commit))).toBeInTheDocument()
    unmount()

    mountQuality(fixture('retained'), 'real')
    await screen.findByRole('region', { name: 'Publication evidence' })
    expect(screen.queryByText(/Fixture/)).not.toBeInTheDocument()
  })

  const availabilityCases: readonly {
    scenario: QualityScenario
    label: string
    rejection?: string
    retained: boolean
  }[] = [
    { scenario: 'retained', label: AVAILABILITY_LABELS.retained, retained: true },
    { scenario: 'not_retained', label: AVAILABILITY_LABELS.not_retained, retained: false },
    { scenario: 'not_installed', label: AVAILABILITY_LABELS.not_installed, retained: false },
    { scenario: 'unobserved', label: AVAILABILITY_LABELS.unobserved, retained: false },
    { scenario: 'unavailable', label: AVAILABILITY_LABELS.unavailable, rejection: 'read_failed', retained: false },
    { scenario: 'invalid', label: AVAILABILITY_LABELS.invalid, rejection: 'stale_or_foreign', retained: false },
    { scenario: 'incompatible', label: AVAILABILITY_LABELS.incompatible, rejection: 'schema_version', retained: false },
  ]

  for (const c of availabilityCases) {
    test(`renders honest publication banner and Models & Reconciliation state for "${c.scenario}"`, async () => {
      const user = userEvent.setup()
      mountQuality(fixture(c.scenario), 'real')

      const pub = await screen.findByRole('region', { name: 'Publication evidence' })
      expect(within(pub).getAllByText(c.label).length).toBeGreaterThan(0)
      if (c.rejection) {
        expect(within(pub).getByText(c.rejection)).toBeInTheDocument()
      }

      const overview = await screen.findByRole('region', { name: 'Quality overview' })
      if (!c.retained) {
        expect(within(overview).getByText(/never counted as passing/i)).toBeInTheDocument()
      }

      await user.click(screen.getByRole('radio', { name: 'Models & Reconciliation' }))
      if (c.retained) {
        expect(await screen.findByRole('region', { name: 'Retained execution identity' })).toBeInTheDocument()
        expect(screen.getByRole('table', { name: /Retained dbt model executions/ })).toBeInTheDocument()
        expect(screen.getByRole('table', { name: /Source file reconciliation rows/ })).toBeInTheDocument()
        expect(screen.getByText('Models & reconciliation passed')).toBeInTheDocument()
      } else {
        expect(await screen.findByText(`No retained execution evidence (${c.label})`)).toBeInTheDocument()
        expect(screen.queryByRole('table', { name: /Retained dbt model executions/ })).not.toBeInTheDocument()
      }
    })
  }

  test('distinguishes retained evidence from all checks passing when a runtime observation fails', async () => {
    mountQuality(fixture('retained_runtime_failed'), 'real')
    const overview = await screen.findByRole('region', { name: 'Quality overview' })
    expect(within(overview).getByText('Retained evidence · check attention required')).toBeInTheDocument()
    expect(within(overview).getAllByText(/1 failed/).length).toBeGreaterThan(0)
    expect(within(overview).queryByText('Retained evidence · all declared checks passed')).not.toBeInTheDocument()
    expect(within(overview).getByText(/not all declared checks passed/i)).toBeInTheDocument()
  })

  test('supports dimension/status filter shortcuts, server-backed filters, pagination, and Catalog object deep links', async () => {
    const user = userEvent.setup()
    window.history.replaceState(null, '', '#quality?object_id=gold.fct_orders')
    mountQuality(fixture('retained'), 'mock')

    const checksPanel = await screen.findByRole('region', { name: 'Checks' })
    expect(within(checksPanel).getByText('gold.fct_orders')).toBeInTheDocument()
    await within(checksPanel).findByRole('list', { name: 'Quality checks' })

    // Clear object deep-link filter.
    await user.click(within(checksPanel).getByRole('button', { name: 'Clear object filter' }))
    await waitFor(() => expect(window.location.hash).toBe('#quality'))

    // Paginate with 10 per page, advance to page 2, then filter via dimension shortcut -> resets to page 1.
    await user.selectOptions(within(checksPanel).getByRole('combobox', { name: 'Per page' }), '10')
    await within(checksPanel).findByText('Showing 1–10 of 59 checks.')
    await user.click(within(checksPanel).getByRole('button', { name: 'Next' }))
    await within(checksPanel).findByText('Showing 11–20 of 59 checks.')
    expect(window.location.hash).toContain('page=2')

    const overview = screen.getByRole('region', { name: 'Quality overview' })
    const uniqBtn = within(overview).getByRole('button', { name: /Uniqueness/ })
    await user.click(uniqBtn)
    expect(uniqBtn).toHaveAttribute('aria-pressed', 'true')
    await within(checksPanel).findByText('Showing 1–9 of 9 checks.')
    expect(window.location.hash).toContain('dimension=uniqueness')
    expect(window.location.hash).not.toContain('page=2')

    // Filtering to an impossible combination shows an honest empty state.
    await user.selectOptions(within(checksPanel).getByRole('combobox', { name: 'Status' }), 'failed')
    expect(await within(checksPanel).findByText('No checks match these filters')).toBeInTheDocument()
  })

  test('opens Check Inspector with definition, expected condition, Catalog links, and Evidence Inspector integration', async () => {
    const user = userEvent.setup()
    mountQuality(fixture('retained'), 'mock')

    const list = await screen.findByRole('list', { name: 'Quality checks' })
    await user.click(within(list).getByRole('link', { name: /dq\.dbt\.daily/ }))

    const inspector = await screen.findByRole('region', { name: 'Check inspector' })
    expect(within(inspector).getByRole('heading', { level: 2, name: 'daily' })).toBeInTheDocument()
    expect(within(inspector).getByText('Gates publication')).toBeInTheDocument()
    expect(window.location.hash).toContain('check=dq.dbt.daily')

    const defPanel = screen.getByRole('region', { name: 'Definition and expected condition' })
    expect(within(defPanel).getByText(/Daily KPIs and category sales/)).toBeInTheDocument()
    expect(within(defPanel).getByText('0 failing rows')).toBeInTheDocument()

    const resultPanel = screen.getByRole('region', { name: 'Observed result and execution metadata' })
    expect(within(resultPanel).getByText('test.datapilot.daily')).toBeInTheDocument()

    const objectsPanel = screen.getByRole('region', { name: 'Associated catalog objects' })
    const catalogLink = within(objectsPanel).getByRole('link', { name: 'gold.daily_kpis' })
    expect(catalogLink).toHaveAttribute('href', '#catalog?object=gold.daily_kpis')

    // Open Horizon's Evidence Panel for this check.
    await user.click(within(inspector).getByRole('button', { name: 'Inspect evidence' }))
    const evidenceDialog = await screen.findByRole('dialog', { name: 'Evidence' })
    expect(within(evidenceDialog).getByRole('heading', { level: 2, name: 'daily' })).toBeInTheDocument()
    expect(within(evidenceDialog).getByText(/GET \/api\/v1\/quality\/checks\/dq\.dbt\.daily/)).toBeInTheDocument()
  })

  test('handles unknown check deep link cleanly with Clear selection', async () => {
    const user = userEvent.setup()
    window.history.replaceState(null, '', '#quality?check=dq.dbt.nope')
    mountQuality(fixture('retained'), 'mock')
    expect(await screen.findByText('No such quality check')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Clear selection' }))
    expect(await screen.findByText('Select a check')).toBeInTheDocument()
  })

  test('distinguishes confirmed snapshot disagreement from unknown snapshot state and recovers on Reload all', async () => {
    const user = userEvent.setup()

    // 1. Confirmed publication drift between summary and checks.
    const base = createMockQualityApi('retained', { latency: 0 })
    let drifted = true
    const driftTransport: QualityTransport = {
      ...base,
      async listChecks(f, p, ps, s) {
        const res = structuredClone((await base.listChecks(f, p, ps, s)) as QualityCheckList)
        if (drifted) res.dataset_version = `synthetic-${'8'.repeat(64)}-${'b'.repeat(64)}`
        return res
      },
    }
    const { unmount } = mountQuality(validatedQuality(driftTransport), 'real')
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Publication changed between requests.')
    // Both panels remain independently preserved.
    expect(screen.getByRole('region', { name: 'Quality overview' })).toBeInTheDocument()
    expect(screen.getByRole('list', { name: 'Quality checks' })).toBeInTheDocument()

    drifted = false
    await user.click(within(alert).getByRole('button', { name: 'Reload all' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    unmount()

    // 2. Availability change (same dataset_version, checks unavailable) is distinguished from publication drift.
    const availTransport: QualityTransport = {
      ...base,
      listChecks: createMockQualityApi('unavailable', { latency: 0 }).listChecks,
    }
    const r2 = mountQuality(validatedQuality(availTransport), 'real')
    const availAlert = await screen.findByRole('alert')
    expect(availAlert).toHaveTextContent('Evidence availability changed between requests.')
    expect(availAlert).not.toHaveTextContent('Publication changed between requests.')
    r2.unmount()

    // 3. Unknown snapshot agreement (not_retained Summary + CheckList: no published_at on list and null evidence_digest)
    // renders a calm status notice (no alert, no alarmist Reload all CTA inside the notice, no duplicate inline unknown callouts).
    window.history.replaceState(null, '', '#quality?check=dq.dbt.daily')
    mountQuality(fixture('not_retained'), 'real')
    const statusBanner = await screen.findByText('Cross-request snapshot agreement is unknown.')
    const statusBox = statusBanner.closest('[role="status"]') as HTMLElement
    expect(statusBox).not.toBeNull()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(statusBox).toHaveTextContent(/not confirmed publication drift/i)
    expect(within(statusBox).queryByRole('button', { name: 'Reload all' })).not.toBeInTheDocument()
    await screen.findByRole('heading', { level: 2, name: 'daily' })
    expect(screen.queryByText('Snapshot agreement with summary is unknown.')).not.toBeInTheDocument()
  })

  test('shows skeletons during loading and isolates endpoint failures with targeted retry', async () => {
    const user = userEvent.setup()
    const base = createMockQualityApi('retained', { latency: 0 })
    let checksDown = true
    const flaky: QualityTransport = {
      ...base,
      async listChecks(f, p, ps, s) {
        if (checksDown) throw new ApiError(503, 'DATA_UNAVAILABLE', 'Checks endpoint down.', 'rid-q503')
        return base.listChecks(f, p, ps, s)
      },
    }
    const { unmount } = mountQuality(validatedQuality(flaky), 'real')
    expect(await screen.findByRole('region', { name: 'Quality overview' })).toBeInTheDocument()
    expect(await screen.findByText('Checks could not be loaded')).toBeInTheDocument()
    expect(screen.getByText('Request ID rid-q503')).toBeInTheDocument()

    checksDown = false
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('list', { name: 'Quality checks' })).toBeInTheDocument()
    unmount()

    // Loading state renders accessible skeletons.
    mountQuality(fixture('retained', 200), 'mock')
    expect(screen.getByRole('status', { name: 'Loading quality summary' })).toBeInTheDocument()
    expect(screen.getByRole('status', { name: 'Loading quality checks' })).toBeInTheDocument()
    expect(await screen.findByRole('list', { name: 'Quality checks' })).toBeInTheDocument()
  })

  test('shows combined Source reconciliation in Evidence Inspector scope on agreement and suppresses it on disagreement while keeping evidence inspectable', async () => {
    const user = userEvent.setup()

    // 1. Confirmed agreement: opening scope evidence includes combined Source reconciliation.
    window.history.replaceState(null, '', '#quality?tab=evidence')
    const r1 = mountQuality(fixture('retained'), 'real')
    await screen.findByRole('region', { name: 'Retained execution identity' })
    const overview1 = screen.getByRole('region', { name: 'Quality overview' })
    await user.click(within(overview1).getByRole('button', { name: 'Inspect evidence' }))
    const dialog1 = await screen.findByRole('dialog', { name: 'Evidence' })
    expect(within(dialog1).getByText('Source reconciliation')).toBeInTheDocument()
    expect(within(dialog1).getByText(/9 of 9 source files reconciled/)).toBeInTheDocument()
    r1.unmount()

    // 2. Snapshot disagreement (summary vs evidence published 1us apart): single workspace alert,
    // combined Source reconciliation suppressed from scope, yet reconciliation evidence stays inspectable.
    const base = createMockQualityApi('retained', { latency: 0 })
    const driftedEvidenceTransport: QualityTransport = {
      ...base,
      async getEvidence(s) {
        const res = structuredClone((await base.getEvidence(s)) as QualityEvidence)
        res.publication.dataset!.published_at = '2020-01-10T00:00:00.000001Z'
        return res
      },
    }
    window.history.replaceState(null, '', '#quality?tab=evidence')
    mountQuality(validatedQuality(driftedEvidenceTransport), 'real')
    await screen.findByRole('region', { name: 'Retained execution identity' })

    const alerts = screen.getAllByRole('alert')
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toHaveTextContent('Publication changed between requests.')

    const overview2 = screen.getByRole('region', { name: 'Quality overview' })
    await user.click(within(overview2).getByRole('button', { name: 'Inspect evidence' }))
    const dialog2 = await screen.findByRole('dialog', { name: 'Evidence' })
    expect(within(dialog2).queryByText('Source reconciliation')).not.toBeInTheDocument()
    expect(within(dialog2).getByText(/Disagreement \(publication drift\)/)).toBeInTheDocument()

    // Close dialog and inspect reconciliation totals independently from the Models & Reconciliation tab.
    await user.click(within(dialog2).getByRole('button', { name: 'Close evidence panel' }))
    await user.click(screen.getByRole('button', { name: 'Inspect totals' }))
    const totalsDialog = await screen.findByRole('dialog', { name: 'Evidence' })
    expect(within(totalsDialog).getByRole('heading', { level: 2, name: 'Reconciliation totals' })).toBeInTheDocument()
    expect(within(totalsDialog).getByText('9 / 9 reconciled')).toBeInTheDocument()
  })

  test('still displays workspace alert, inline detail notice, and Evidence Inspector for checks vs detail disagreement when summary fails', async () => {
    const user = userEvent.setup()
    const base = createMockQualityApi('retained', { latency: 0 })
    const transport: QualityTransport = {
      ...base,
      async getSummary() {
        throw new ApiError(500, 'INTERNAL_ERROR', 'Summary failed.', 'rid-sum500')
      },
      async getCheck(id, s) {
        const res = structuredClone((await base.getCheck(id, s)) as QualityCheckDetail)
        res.dataset_version = `synthetic-${'7'.repeat(64)}-${'b'.repeat(64)}`
        return res
      },
    }
    window.history.replaceState(null, '', '#quality?check=dq.dbt.daily')
    mountQuality(validatedQuality(transport), 'real')

    expect(await screen.findByText('Quality summary could not be loaded')).toBeInTheDocument()
    expect(await screen.findByRole('list', { name: 'Quality checks' })).toBeInTheDocument()
    const inspector = await screen.findByRole('region', { name: 'Check inspector' })
    expect(within(inspector).getByRole('heading', { level: 2, name: 'daily' })).toBeInTheDocument()
    expect(within(inspector).getByText(/Snapshot differs from another loaded response\./)).toBeInTheDocument()

    const alerts = screen.getAllByRole('alert')
    expect(alerts.some((a) => a.textContent?.includes('Publication changed between requests.'))).toBe(true)
    expect(alerts.some((a) => a.textContent?.includes('Quality summary could not be loaded'))).toBe(true)

    // Evidence Inspector remains usable even when summary failed and surfaces the pairwise disagreement.
    await user.click(within(inspector).getByRole('button', { name: 'Inspect evidence' }))
    const dialog = await screen.findByRole('dialog', { name: 'Evidence' })
    expect(within(dialog).getByText(/Differs from checks/)).toBeInTheDocument()
  })

  test('clears stale narrow-viewport focus intent when a clicked check fails before later external navigation', async () => {
    const user = userEvent.setup()
    const base = createMockQualityApi('retained', { latency: 0 })
    const transport: QualityTransport = {
      ...base,
      async getCheck(id, s) {
        if (id === 'dq.dbt.amounts') {
          throw new ApiError(500, 'INTERNAL_ERROR', 'Amounts detail failed.', 'rid-det500')
        }
        return base.getCheck(id, s)
      },
    }

    mountQuality(validatedQuality(transport), 'mock')
    const list = await screen.findByRole('list', { name: 'Quality checks' })

    // Click dq.dbt.amounts on narrow viewport (matchMedia returns false in jsdom) -> fails, clearing focus intent.
    await user.click(within(list).getByRole('link', { name: /dq\.dbt\.amounts/ }))
    expect(await screen.findByText('Check detail could not be loaded')).toBeInTheDocument()

    // Move focus to Reload all button, then navigate externally via popstate to dq.dbt.daily.
    const reloadBtn = screen.getByRole('button', { name: 'Reload all' })
    reloadBtn.focus()
    expect(reloadBtn).toHaveFocus()

    act(() => {
      window.history.replaceState(null, '', '#quality?check=dq.dbt.daily')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    const dailyHeading = await screen.findByRole('heading', { level: 2, name: 'daily' })
    expect(dailyHeading).not.toHaveFocus()
    expect(reloadBtn).toHaveFocus()
  })
})

describe('Check inspector focus on explicit Close', () => {
  const closeOf = () => within(screen.getByRole('region', { name: 'Check inspector' })).getByRole('button', { name: 'Close' })
  const dailyLink = async () => within(await screen.findByRole('list', { name: 'Quality checks' })).getByRole('link', { name: /dq\.dbt\.daily/ })

  test('Enter on a check then Enter on Close returns keyboard focus to that check link', async () => {
    const user = userEvent.setup()
    mountQuality(fixture('retained'), 'mock')
    const link = await dailyLink()
    link.focus()
    await user.keyboard('{Enter}')
    await screen.findByRole('heading', { level: 2, name: 'daily' })
    closeOf().focus()
    await user.keyboard('{Enter}')
    await screen.findByText('Select a check')
    expect(window.location.hash).not.toContain('check=')
    expect(await dailyLink()).toHaveFocus()
  })

  test('clicking Close returns focus to the check link', async () => {
    const user = userEvent.setup()
    mountQuality(fixture('retained'), 'mock')
    await user.click(await dailyLink())
    await screen.findByRole('heading', { level: 2, name: 'daily' })
    await user.click(closeOf())
    await screen.findByText('Select a check')
    expect(await dailyLink()).toHaveFocus()
  })

  test('falls back to the empty inspector when a filter hid the check link, never to the body', async () => {
    const user = userEvent.setup()
    mountQuality(fixture('retained'), 'mock')
    await user.click(await dailyLink())
    await screen.findByRole('heading', { level: 2, name: 'daily' })
    await user.selectOptions(screen.getByLabelText('Status'), 'failed')
    await waitFor(() => expect(window.location.hash).toContain('status=failed'))
    await screen.findByRole('heading', { level: 2, name: 'daily' })
    expect(screen.queryByRole('link', { name: /dq\.dbt\.daily/ })).not.toBeInTheDocument()
    await user.click(closeOf())
    await screen.findByText('Select a check')
    expect(screen.getByRole('region', { name: 'Check inspector' })).toHaveFocus()
    expect(document.body).not.toHaveFocus()
  })

  test('Clear selection on an unknown deep link moves focus to the inspector, not the body', async () => {
    const user = userEvent.setup()
    window.history.replaceState(null, '', '#quality?check=dq.dbt.nope')
    mountQuality(fixture('retained'), 'mock')
    await user.click(await screen.findByRole('button', { name: 'Clear selection' }))
    await screen.findByText('Select a check')
    expect(screen.getByRole('region', { name: 'Check inspector' })).toHaveFocus()
  })

  test('history navigation that clears the selection does not steal focus', async () => {
    const user = userEvent.setup()
    mountQuality(fixture('retained'), 'mock')
    await user.click(await dailyLink())
    await screen.findByRole('heading', { level: 2, name: 'daily' })
    const reload = screen.getByRole('button', { name: 'Reload all' })
    reload.focus()
    act(() => {
      window.history.replaceState(null, '', '#quality')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    await screen.findByText('Select a check')
    expect(reload).toHaveFocus()
  })

  test('at the wide layout Enter keeps focus on the link and Close still returns to it', async () => {
    const user = userEvent.setup()
    const spy = vi.spyOn(window, 'matchMedia').mockImplementation((q: string) => ({ matches: q === '(min-width: 80rem)', media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false }) as MediaQueryList)
    try {
      mountQuality(fixture('retained'), 'mock')
      const link = await dailyLink()
      link.focus()
      await user.keyboard('{Enter}')
      const heading = await screen.findByRole('heading', { level: 2, name: 'daily' })
      expect(link).toHaveFocus()
      expect(heading).not.toHaveFocus()
      closeOf().focus()
      await user.keyboard('{Enter}')
      await screen.findByText('Select a check')
      expect(await dailyLink()).toHaveFocus()
    } finally { spy.mockRestore() }
  })

  test('a stale Close intent does not steal focus from a later back navigation', async () => {
    const user = userEvent.setup()
    mountQuality(fixture('retained'), 'mock')
    await user.click(await dailyLink())
    await screen.findByRole('heading', { level: 2, name: 'daily' })
    await user.click(closeOf())
    await screen.findByText('Select a check')
    const reload = screen.getByRole('button', { name: 'Reload all' })
    reload.focus()
    act(() => {
      window.history.replaceState(null, '', '#quality?check=dq.dbt.daily')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    await screen.findByRole('heading', { level: 2, name: 'daily' })
    act(() => {
      window.history.replaceState(null, '', '#quality')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    await screen.findByText('Select a check')
    expect(reload).toHaveFocus()
  })
})

describe('Horizon shell and bidirectional Catalog integration', () => {
  function mountApp(initialHash: string, scenario: QualityScenario = 'retained') {
    window.history.replaceState(null, '', initialHash)
    return render(
      <LazyMotion features={features}>
        <App
          api={validated(createMockApi(undefined, { latency: 0 }))}
          lab={validatedLab(createMockLabApi(undefined, { latency: 0 }))}
          catalog={validatedCatalog(createMockCatalogApi(undefined, { latency: 0 }))}
          quality={fixture(scenario)}
          mode="mock"
        />
      </LazyMotion>,
    )
  }

  test('activates lazy-loaded Quality Center from Shell navigation and Command Palette with Evidence Panel support', async () => {
    const user = userEvent.setup()
    mountApp('#overview')

    const nav = await screen.findByRole('navigation', { name: 'Primary' })
    const qualityLink = within(nav).getByRole('link', { name: /Quality Center/ })
    expect(qualityLink).not.toHaveTextContent('Planned')

    await user.click(qualityLink)
    expect(await screen.findByRole('heading', { level: 1, name: 'Data Quality Center' })).toBeInTheDocument()
    expect(document.title).toBe('Data Quality Center · DataPilot')
    expect(await screen.findByRole('region', { name: 'Quality overview' })).toBeInTheDocument()

    // Evidence Panel is available on the live Quality workspace. The Shell toggle exists only once the workspace's
    // useEvidenceSource effect has registered its source, which commits after the overview first renders: wait for it.
    await user.click(await screen.findByRole('button', { name: 'Show evidence panel' }))
    const dialog = await screen.findByRole('dialog', { name: 'Evidence' })
    expect(dialog).toHaveTextContent(/GET \/api\/v1\/quality/)
    await user.click(within(dialog).getByRole('button', { name: 'Close evidence panel' }))

    // Command Palette lists Quality Center as Current (not Planned) and switches workspaces.
    await user.keyboard('{Control>}k{/Control}')
    const palette = screen.getByRole('dialog', { name: 'Command menu' })
    const qualityOption = within(palette).getByRole('option', { name: /Data Quality Center/ })
    expect(qualityOption).toHaveTextContent('Current')
    expect(qualityOption).not.toHaveTextContent('Planned')
    await user.keyboard('{Escape}')
  })

  test('navigates bidirectionally between Catalog and Quality using exact object_id filters and supports Back navigation', async () => {
    const user = userEvent.setup()
    mountApp('#catalog?object=gold.daily_kpis')

    expect(await screen.findByRole('heading', { level: 2, name: 'daily_kpis' })).toBeInTheDocument()
    const toQuality = screen.getByRole('link', { name: 'View quality checks for this object' })
    expect(toQuality).toHaveAttribute('href', '#quality?object_id=gold.daily_kpis')

    await user.click(toQuality)
    expect(await screen.findByRole('heading', { level: 1, name: 'Data Quality Center' })).toBeInTheDocument()
    const list = await screen.findByRole('list', { name: 'Quality checks' })
    expect(within(list).getAllByRole('link').length).toBeGreaterThan(0)
    expect(screen.getByRole('link', { name: 'gold.daily_kpis' })).toHaveAttribute('href', '#catalog?object=gold.daily_kpis')

    // Click back to Catalog from the check inspector's Associated catalog objects link.
    await user.click(within(list).getAllByRole('link')[0])
    const objectsPanel = await screen.findByRole('region', { name: 'Associated catalog objects' })
    await user.click(within(objectsPanel).getByRole('link', { name: 'gold.daily_kpis' }))
    expect(await screen.findByRole('heading', { level: 1, name: 'Data Catalog' })).toBeInTheDocument()
    expect(await screen.findByRole('heading', { level: 2, name: 'daily_kpis' })).toBeInTheDocument()

    // Popstate back to Quality restores the filtered Quality workspace cleanly.
    act(() => {
      window.history.replaceState(null, '', '#quality?object_id=gold.daily_kpis')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(await screen.findByRole('heading', { level: 1, name: 'Data Quality Center' })).toBeInTheDocument()
  })

  test('shows an honest empty state when navigating from a Catalog object with no direct quality checks', async () => {
    const user = userEvent.setup()
    mountApp('#catalog?object=metric.gmv_brl')

    expect(await screen.findByRole('heading', { level: 2, name: 'gmv_brl' })).toBeInTheDocument()
    const toQuality = screen.getByRole('link', { name: 'View quality checks for this object' })
    expect(toQuality).toHaveAttribute('href', '#quality?object_id=metric.gmv_brl')

    await user.click(toQuality)
    expect(await screen.findByText('No direct checks for this catalog object')).toBeInTheDocument()
    expect(screen.getByText(/Absence of direct checks is not evidence of passing or failing/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'metric.gmv_brl' })).toHaveAttribute('href', '#catalog?object=metric.gmv_brl')

    await user.click(screen.getByRole('button', { name: 'Clear object filter' }))
    expect(await screen.findByRole('list', { name: 'Quality checks' })).toBeInTheDocument()
  })
})
