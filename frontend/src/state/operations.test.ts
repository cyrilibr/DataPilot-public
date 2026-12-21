import { act, renderHook, waitFor } from '@testing-library/react'
import { ApiError } from '../api/errors'
import { createApi } from '../api/config'
import {
  OPERATIONS_RESPONSE_MAX_RUNS,
  OPERATIONS_WINDOW_MAX_RUNS,
  type OperationsApi,
  type OperationsHealth,
  type OperationsPipeline,
  type OperationsTransport,
} from '../api/operations-types'
import { validatedOperations } from '../api/operations-validate'
import {
  buildOperationsHealthFixture,
  buildOperationsPipelineFixture,
  createMockOperationsApi,
  type OperationsScenario,
} from '../mock/operations'
import {
  DEFAULT_ENGINEERING_SCOPE,
  engineeringHash,
  filterOperationsRuns,
  isOperationsDisabledError,
  normalizeEngineeringScope,
  observationTimestampsOf,
  parseEngineeringScope,
  resolveSelectedRun,
  useOperations,
} from './useOperations'

const deferred = <T,>() => {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const mockApi = (scenario: OperationsScenario = 'healthy'): OperationsApi =>
  validatedOperations(createMockOperationsApi(scenario, { latency: 0 }))

beforeEach(() => {
  window.history.replaceState(null, '', '#engineering')
})

afterEach(() => {
  window.history.replaceState(null, '', '#')
  vi.useRealTimers()
})

describe('URL-backed Engineering scope parsing, serialization, and normalization', () => {
  test('round-trips filters and selected run_id while omitting defaults', () => {
    expect(engineeringHash(DEFAULT_ENGINEERING_SCOPE)).toBe('#engineering')
    expect(parseEngineeringScope('#engineering')).toEqual(DEFAULT_ENGINEERING_SCOPE)

    const full = { state: 'failed' as const, source: 'synthetic' as const, run: 42 }
    const hash = engineeringHash(full)
    expect(hash).toBe('#engineering?state=failed&source=synthetic&run=42')
    expect(parseEngineeringScope(hash)).toEqual(full)
  })

  test('rejects unknown, repeated, zero, negative, leading-zero, and out-of-range parameters one key at a time', () => {
    expect(
      parseEngineeringScope('#engineering?state=paused&source=unknown&run=0&extra=1'),
    ).toEqual(DEFAULT_ENGINEERING_SCOPE)
    expect(
      parseEngineeringScope('#engineering?state=failed&state=running&source=olist&source=synthetic&run=1&run=2'),
    ).toEqual(DEFAULT_ENGINEERING_SCOPE)
    expect(parseEngineeringScope('#engineering?run=-5')).toEqual(DEFAULT_ENGINEERING_SCOPE)
    expect(parseEngineeringScope('#engineering?run=01')).toEqual(DEFAULT_ENGINEERING_SCOPE)
    expect(parseEngineeringScope('#engineering?run=1.5')).toEqual(DEFAULT_ENGINEERING_SCOPE)
    expect(parseEngineeringScope('#engineering?run=2147483648')).toEqual(DEFAULT_ENGINEERING_SCOPE)

    // Valid sibling parameters survive malformed neighbors.
    expect(parseEngineeringScope('#engineering?state=running&source=bad&run=7')).toEqual({
      state: 'running',
      run: 7,
    })

    expect(
      normalizeEngineeringScope({
        state: 'bogus' as never,
        source: 'synthetic',
        run: 0,
      }),
    ).toEqual({ source: 'synthetic' })
  })
})

describe('independent resource loading, failure isolation, targeted retries, and default-disabled 404s', () => {
  test('loads /health and /pipeline independently, preserves independent timestamps, and never polls automatically', async () => {
    vi.useFakeTimers()
    const getHealth = vi.fn(() => Promise.resolve(buildOperationsHealthFixture('healthy')))
    const getPipeline = vi.fn(() => Promise.resolve(buildOperationsPipelineFixture('healthy')))
    const api = validatedOperations({ getHealth, getPipeline })

    const { result } = renderHook(() => useOperations(api))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(result.current.health.data?.readiness.status).toBe('ready')
    expect(result.current.pipeline.data?.orchestration.runs).toHaveLength(1)
    expect(getHealth).toHaveBeenCalledTimes(1)
    expect(getPipeline).toHaveBeenCalledTimes(1)

    // Independent timestamps across caches and routes are preserved separately.
    const ts = result.current.timestamps
    expect(ts.healthGeneratedAt).not.toBe(ts.pipelineGeneratedAt)
    expect(ts.readinessObservedAt).not.toBe(ts.componentsObservedAt)
    expect(ts.readinessObservedAt).not.toBe(ts.healthOrchestrationObservedAt)
    expect(ts.pipelinePublicationObservedAt).not.toBe(ts.dbtEvidenceObservedAt)

    // Advance timers by 2 minutes: zero automatic polling calls occur.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000)
    })
    expect(getHealth).toHaveBeenCalledTimes(1)
    expect(getPipeline).toHaveBeenCalledTimes(1)
  })

  test('isolates /health failure from /pipeline and supports targeted retry of only the failed resource', async () => {
    let healthAttempt = 0
    const getHealth = vi.fn(() => {
      healthAttempt += 1
      if (healthAttempt === 1) {
        return Promise.reject(new ApiError(500, 'INTERNAL_ERROR', 'Health cache error.', 'req-h1'))
      }
      return Promise.resolve(buildOperationsHealthFixture('healthy'))
    })
    const getPipeline = vi.fn(() => Promise.resolve(buildOperationsPipelineFixture('healthy')))
    const api = validatedOperations({ getHealth, getPipeline })

    const { result } = renderHook(() => useOperations(api))
    await waitFor(() => {
      expect(result.current.health.error).toBeDefined()
      expect(result.current.pipeline.data).toBeDefined()
    })

    expect(result.current.health.data).toBeUndefined()
    expect(result.current.health.error).toMatchObject({ status: 500, code: 'INTERNAL_ERROR', requestId: 'req-h1' })
    expect(result.current.healthDisabled).toBe(false)
    expect(result.current.pipeline.data?.orchestration.runs).toHaveLength(1)
    expect(result.current.publicationComparison.status).toBe('unknown')

    // Targeted retry refreshes ONLY /health without touching /pipeline.
    act(() => result.current.reloadHealth())
    await waitFor(() => expect(result.current.health.data?.readiness.status).toBe('ready'))

    expect(getHealth).toHaveBeenCalledTimes(2)
    expect(getPipeline).toHaveBeenCalledTimes(1)
    expect(result.current.publicationComparison.status).toBe('same_publication')
  })

  test('isolates /pipeline failure from /health and supports targeted /pipeline recovery', async () => {
    let pipeAttempt = 0
    const getHealth = vi.fn(() => Promise.resolve(buildOperationsHealthFixture('healthy')))
    const getPipeline = vi.fn(() => {
      pipeAttempt += 1
      if (pipeAttempt === 1) {
        return Promise.reject(new ApiError(0, 'NETWORK_ERROR', 'Cannot reach API.'))
      }
      return Promise.resolve(buildOperationsPipelineFixture('active_run_held'))
    })
    const api = validatedOperations({ getHealth, getPipeline })

    const { result } = renderHook(() => useOperations(api))
    await waitFor(() => {
      expect(result.current.health.data).toBeDefined()
      expect(result.current.pipeline.error).toBeDefined()
    })

    expect(result.current.health.data?.readiness.status).toBe('ready')
    expect(result.current.pipeline.error?.code).toBe('NETWORK_ERROR')

    act(() => result.current.reloadPipeline())
    await waitFor(() => expect(result.current.pipeline.data?.orchestration.active_run?.run_id).toBe(6))

    expect(getHealth).toHaveBeenCalledTimes(1)
    expect(getPipeline).toHaveBeenCalledTimes(2)
  })

  test('recognizes default-disabled backend 404 NOT_FOUND distinctly from other errors', async () => {
    const { result } = renderHook(() => useOperations(mockApi('disabled')))
    await waitFor(() => {
      expect(result.current.health.error).toBeDefined()
      expect(result.current.pipeline.error).toBeDefined()
    })

    expect(result.current.healthDisabled).toBe(true)
    expect(result.current.pipelineDisabled).toBe(true)
    expect(result.current.operationsDisabled).toBe(true)
    expect(result.current.health.error?.requestId).toBe('demo-operations-01')
    expect(isOperationsDisabledError(new ApiError(500, 'INTERNAL_ERROR', 'boom'))).toBe(false)
    expect(isOperationsDisabledError(new ApiError(404, 'NOT_FOUND', 'No such route.'))).toBe(true)
  })
})

describe('cancellation and stale response suppression', () => {
  test('ignores a stale 200 OK response arriving after reload cancellation', async () => {
    const h1 = deferred<OperationsHealth>()
    const h2 = deferred<OperationsHealth>()
    const p1 = deferred<OperationsPipeline>()
    let hCalls = 0
    const signals: AbortSignal[] = []

    const transport: OperationsTransport = {
      getHealth: (signal) => {
        if (signal) signals.push(signal)
        hCalls += 1
        return hCalls === 1 ? h1.promise : h2.promise
      },
      getPipeline: () => p1.promise,
    }
    const api = validatedOperations(transport)

    const { result } = renderHook(() => useOperations(api))
    expect(result.current.health.loading).toBe(true)

    // Trigger targeted reload before first health request finishes.
    act(() => result.current.reloadHealth())
    expect(signals[0]?.aborted).toBe(true)
    expect(signals[1]?.aborted).toBe(false)

    // Second request settles with degraded state.
    const secondHealth = buildOperationsHealthFixture('degraded')
    await act(async () => {
      h2.resolve(secondHealth)
      await Promise.resolve()
    })
    await waitFor(() => expect(result.current.health.data?.readiness.status).toBe('degraded'))

    // Stale first request now resolves with healthy 200 OK: MUST be dropped.
    await act(async () => {
      h1.resolve(buildOperationsHealthFixture('healthy'))
      p1.resolve(buildOperationsPipelineFixture('degraded'))
      await Promise.resolve()
    })
    await waitFor(() => expect(result.current.pipeline.data).toBeDefined())
    expect(result.current.health.data?.readiness.status).toBe('degraded')
  })

  test('aborts in-flight requests on unmount and ignores late resolutions', async () => {
    const h = deferred<OperationsHealth>()
    const p = deferred<OperationsPipeline>()
    let hSignal: AbortSignal | undefined
    let pSignal: AbortSignal | undefined
    const api = validatedOperations({
      getHealth: (s) => {
        hSignal = s
        return h.promise
      },
      getPipeline: (s) => {
        pSignal = s
        return p.promise
      },
    })

    const { unmount } = renderHook(() => useOperations(api))
    expect(hSignal?.aborted).toBe(false)
    expect(pSignal?.aborted).toBe(false)

    unmount()
    expect(hSignal?.aborted).toBe(true)
    expect(pSignal?.aborted).toBe(true)

    await act(async () => {
      h.resolve(buildOperationsHealthFixture('healthy'))
      p.resolve(buildOperationsPipelineFixture('healthy'))
      await Promise.resolve()
    })
  })
})

describe('non-atomic publication identity comparison and insufficient evidence', () => {
  test('detects 1-microsecond publication drift between /health and /pipeline while preserving both observed_at instants', async () => {
    const { result } = renderHook(() => useOperations(mockApi('split_responses_drifted')))
    await waitFor(() => {
      expect(result.current.health.data).toBeDefined()
      expect(result.current.pipeline.data).toBeDefined()
    })

    const cmp = result.current.publicationComparison
    expect(cmp.status).toBe('different_publication')
    if (cmp.status === 'different_publication') {
      expect(cmp.fields).toEqual(['published_at'])
      expect(cmp.observed_at).toEqual([
        result.current.health.data!.publication.observed_at,
        result.current.pipeline.data!.publication.observed_at,
      ])
    }
  })

  test('reports unknown publication comparison when either response lacks observed publication evidence', async () => {
    const { result } = renderHook(() => useOperations(mockApi('not_ready_missing_publication')))
    await waitFor(() => {
      expect(result.current.health.data).toBeDefined()
      expect(result.current.pipeline.data).toBeDefined()
    })
    expect(result.current.publicationComparison.status).toBe('unknown')
    expect(observationTimestampsOf(undefined, undefined)).toEqual({
      healthGeneratedAt: null,
      pipelineGeneratedAt: null,
      readinessObservedAt: null,
      healthPublicationObservedAt: null,
      componentsObservedAt: null,
      qualityObservedAt: null,
      healthOrchestrationObservedAt: null,
      pipelinePublicationObservedAt: null,
      dbtEvidenceObservedAt: null,
      pipelineOrchestrationObservedAt: null,
    })
  })
})

describe('bounded run selection, filtering, deep links, Back/Forward navigation, and unavailable runs', () => {
  test('hydrates deep link, filters bounded runs without mutating totals, and handles Back/Forward navigation', async () => {
    window.history.replaceState(null, '', '#engineering?state=failed&run=2')
    const { result } = renderHook(() => useOperations(mockApi('active_run_held')))
    await waitFor(() => expect(result.current.pipeline.data).toBeDefined())

    // Initial deep-linked selection and filter.
    expect(result.current.scope).toEqual({ state: 'failed', run: 2 })
    expect(result.current.filteredRuns?.map((r) => r.run_id)).toEqual([2])
    expect(result.current.selectedRun).toMatchObject({ status: 'selected', hiddenByFilter: false })
    expect(result.current.pipeline.data?.orchestration.totals?.failed).toBe(1)
    expect(result.current.pipeline.data?.orchestration.window?.max_runs).toBe(OPERATIONS_WINDOW_MAX_RUNS)

    // Selecting a run that exists in runs[] but is excluded by the current state filter reports hiddenByFilter: true.
    act(() => result.current.selectRun(6))
    expect(window.location.hash).toBe('#engineering?state=failed&run=6')
    expect(result.current.selectedRun).toMatchObject({ status: 'selected', hiddenByFilter: true })

    // Filtering by source uses replaceState; clearing filters keeps the selected run.
    act(() => result.current.setFilter({ state: undefined, source: 'olist' }))
    expect(window.location.hash).toBe('#engineering?source=olist&run=6')
    expect(result.current.filteredRuns?.map((r) => r.run_id)).toEqual([3])

    act(() => result.current.clearFilters())
    expect(window.location.hash).toBe('#engineering?run=6')
    expect(result.current.filteredRuns).toHaveLength(6)
    expect(result.current.selectedRun).toMatchObject({ status: 'selected', hiddenByFilter: false })

    // Simulate Back navigation to deep link #engineering?state=failed&run=2 via popstate.
    act(() => {
      window.history.replaceState(null, '', '#engineering?state=failed&run=2')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(result.current.scope).toEqual({ state: 'failed', run: 2 })
    expect(result.current.selectedRun).toMatchObject({ status: 'selected', hiddenByFilter: false })

    // Simulate Forward navigation via hashchange.
    act(() => {
      window.history.replaceState(null, '', '#engineering?run=6')
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    expect(result.current.scope).toEqual({ run: 6 })
  })

  test('reports exact unavailable-run reasons across truncated windows, empty/unavailable ledgers, and errors', async () => {
    // 1. Truncated 50-run window returning 10 runs: run #1 is outside the 10-run response limit.
    window.history.replaceState(null, '', '#engineering?run=1')
    const truncated = renderHook(() => useOperations(mockApi('window_truncated_outside_window')))
    await waitFor(() => expect(truncated.result.current.pipeline.data).toBeDefined())
    expect(truncated.result.current.pipeline.data?.orchestration.runs).toHaveLength(OPERATIONS_RESPONSE_MAX_RUNS)
    expect(truncated.result.current.selectedRun).toMatchObject({
      status: 'unavailable',
      runId: 1,
      reason: 'outside_response_limit',
    })
    truncated.unmount()

    // 2. Non-truncated window where run #99 is not present.
    window.history.replaceState(null, '', '#engineering?run=99')
    const missing = renderHook(() => useOperations(mockApi('healthy')))
    await waitFor(() => expect(missing.result.current.pipeline.data).toBeDefined())
    expect(missing.result.current.selectedRun).toMatchObject({
      status: 'unavailable',
      runId: 99,
      reason: 'not_in_recent_runs',
    })
    missing.unmount()

    // 3. Empty ledger.
    const empty = renderHook(() => useOperations(mockApi('ledger_empty')))
    await waitFor(() => expect(empty.result.current.pipeline.data).toBeDefined())
    expect(empty.result.current.selectedRun).toMatchObject({
      status: 'unavailable',
      runId: 99,
      reason: 'ledger_empty',
    })
    empty.unmount()

    // 4. Not installed / unavailable ledger.
    const notInstalled = renderHook(() => useOperations(mockApi('ledger_not_installed')))
    await waitFor(() => expect(notInstalled.result.current.pipeline.data).toBeDefined())
    expect(notInstalled.result.current.selectedRun).toMatchObject({
      status: 'unavailable',
      runId: 99,
      reason: 'ledger_unavailable',
    })
    notInstalled.unmount()

    // 5. Pipeline endpoint error.
    const errored = renderHook(() => useOperations(mockApi('disabled')))
    await waitFor(() => expect(errored.result.current.pipeline.error).toBeDefined())
    expect(errored.result.current.selectedRun).toMatchObject({
      status: 'unavailable',
      runId: 99,
      reason: 'pipeline_error',
    })
    errored.unmount()

    // Direct helper check for filterOperationsRuns.
    const runs = buildOperationsPipelineFixture('active_run_held').orchestration.runs
    expect(filterOperationsRuns(runs, { state: 'cancelled', source: 'olist' }).map((r) => r.run_id)).toEqual([3])
    expect(resolveSelectedRun({ data: undefined, error: undefined, loading: true }, 5, [])).toEqual({
      status: 'loading',
      runId: 5,
    })
  })
})

describe('workspace isolation: zero unsolicited requests or URL mutations affecting existing workspaces', () => {
  test('makes zero requests when api is absent or disabled by options, and never mutates non-Engineering hashes', async () => {
    window.history.replaceState(null, '', '#quality?dimension=validity&page=2')
    const getHealth = vi.fn(() => Promise.resolve(buildOperationsHealthFixture('healthy')))
    const getPipeline = vi.fn(() => Promise.resolve(buildOperationsPipelineFixture('healthy')))
    const api = validatedOperations({ getHealth, getPipeline })

    // Disabled via options -> zero requests.
    const idle = renderHook(() => useOperations(api, { health: false, pipeline: false }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(getHealth).not.toHaveBeenCalled()
    expect(getPipeline).not.toHaveBeenCalled()
    expect(idle.result.current.scope).toEqual(DEFAULT_ENGINEERING_SCOPE)
    idle.unmount()

    // Monitoring-only usage on #monitoring -> loads ONLY /health, never calls /pipeline, never alters #monitoring hash.
    window.history.replaceState(null, '', '#monitoring')
    const monitoring = renderHook(() => useOperations(api, { health: true, pipeline: false }))
    await waitFor(() => expect(monitoring.result.current.health.data).toBeDefined())
    expect(getHealth).toHaveBeenCalledTimes(1)
    expect(getPipeline).toHaveBeenCalledTimes(0)

    act(() => {
      monitoring.result.current.setFilter({ state: 'failed' })
      monitoring.result.current.selectRun(2)
    })
    expect(window.location.hash).toBe('#monitoring')
    monitoring.unmount()

    // Popstate/hashchange on #quality does not mutate Engineering state or touch #quality URL.
    window.history.replaceState(null, '', '#quality?status=failed')
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    try {
      const setup = createApi({ VITE_API_MODE: 'real', VITE_API_BASE_URL: 'http://real-api.test' }, '')
      expect(setup.operations).toBeDefined()
      // Constructing createApi triggers zero Operations network calls.
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
    }
  })
})
