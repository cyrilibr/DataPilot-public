import { instantMicros, sameInstant } from '../lib/dates'
import { createApi } from './config'
import { ApiError } from './errors'
import { createGet, createHttpOperationsApi } from './http'
import {
  OPERATIONS_ATTEMPT_RESULTS,
  OPERATIONS_ATTEMPT_STATES,
  OPERATIONS_ATTRIBUTIONS,
  OPERATIONS_COMPLETENESS,
  OPERATIONS_COPILOT_STATES,
  OPERATIONS_DATABASE_STATES,
  OPERATIONS_ERROR_CLASSES,
  OPERATIONS_ERROR_CODES,
  OPERATIONS_EVIDENCE_AVAILABILITIES,
  OPERATIONS_HEALTH_PATH,
  OPERATIONS_LAB_STATES,
  OPERATIONS_LEDGER_REASONS,
  OPERATIONS_LEDGER_STATES,
  OPERATIONS_OPTIONAL_COMPONENT_STATES,
  OPERATIONS_OUTCOMES,
  OPERATIONS_PIPELINE_PATH,
  OPERATIONS_REQUEST_DEADLINE_MS,
  OPERATIONS_PUBLICATION_CHECK_STATES,
  OPERATIONS_PUBLICATION_REASONS,
  OPERATIONS_READINESS_STATUSES,
  OPERATIONS_RESPONSE_MAX_RUNS,
  OPERATIONS_RUN_STATES,
  OPERATIONS_SOURCES,
  OPERATIONS_STAGES,
  OPERATIONS_SUPERVISION_STATES,
  OPERATIONS_WINDOW_MAX_RUNS,
  type OperationsHealth,
  type OperationsPipeline,
} from './operations-types'
import {
  activeRunSupervisionEpistemicState,
  compareOperationsPublications,
  orchestrationEpistemicState,
  parseOperationsError,
  parseOperationsHealth,
  parseOperationsPipeline,
  publicationEpistemicState,
  publicationIdentityOf,
  readinessPublicationEpistemicState,
  retainedEvidenceEpistemicState,
  validatedOperations,
} from './operations-validate'
import {
  OPERATIONS_DATA_SCENARIOS,
  OPERATIONS_ERROR_SCENARIOS,
  OPERATIONS_FIXTURE,
  buildOperationsHealthFixture,
  buildOperationsPipelineFixture,
  createMockOperationsApi,
  type OperationsScenario,
} from '../mock/operations'

const mock = (scenario: OperationsScenario = 'healthy') => createMockOperationsApi(scenario, { latency: 0 })
const api = (scenario: OperationsScenario = 'healthy') => validatedOperations(mock(scenario))

const errMsg = (fn: () => unknown): string => {
  try {
    fn()
  } catch (e) {
    expect(e).toBeInstanceOf(ApiError)
    expect((e as ApiError).code).toBe('BAD_RESPONSE')
    return (e as ApiError).message
  }
  throw new Error('expected BAD_RESPONSE error')
}

const WITHHELD_TOKENS = [
  'uptime_seconds',
  'requests_total',
  'by_status_class',
  'server_error_rate',
  'supervisor_pid',
  'supervisor_nonce',
  'fence_digest',
  'xact_id',
  'evidence_digest',
  'batch_id',
  'exit_code',
  'definitions_revision',
  'archive_sha256',
  'target_dataset_version',
  'API_PASSWORD',
] as const

describe('fixture provenance, non-fabrication, and full backend state coverage', () => {
  test('provenance metadata labels all fixtures as synthetic and pinned to the accepted backend contract', () => {
    expect(OPERATIONS_FIXTURE.kind).toBe('synthetic_fixture_only')
    expect(OPERATIONS_FIXTURE.backend_contract_commit).toBe('669445644de19d8bbc34903a796e0478248ede40')
    expect(OPERATIONS_FIXTURE.endpoints).toEqual([OPERATIONS_HEALTH_PATH, OPERATIONS_PIPELINE_PATH])
    expect(OPERATIONS_FIXTURE.live_warehouse_read).toBe(false)
    expect(OPERATIONS_FIXTURE.execution_evidence).toBe('synthetic_fixture_only')
  })

  test('every data scenario validates strictly on both endpoints and leaks zero withheld fields', async () => {
    const seenReadiness = new Set<string>()
    const seenDatabase = new Set<string>()
    const seenPubCheck = new Set<string>()
    const seenPubReason = new Set<string>()
    const seenOptional = new Set<string>()
    const seenLab = new Set<string>()
    const seenCopilot = new Set<string>()
    const seenAvailability = new Set<string>()
    const seenCompleteness = new Set<string>()
    const seenLedgerState = new Set<string>()
    const seenLedgerReason = new Set<string>()
    const seenAttribution = new Set<string>()
    const seenRunState = new Set<string>()
    const seenAttemptState = new Set<string>()
    const seenStage = new Set<string>()
    const seenSource = new Set<string>()
    const seenOutcome = new Set<string>()
    const seenAttemptResult = new Set<string>()
    const seenSupervision = new Set<string>()
    const seenAwaiting = new Set<boolean | null>()

    for (const scenario of OPERATIONS_DATA_SCENARIOS) {
      const client = api(scenario)
      const [health, pipeline] = await Promise.all([client.getHealth(), client.getPipeline()])

      // /health never carries detailed runs[] or orchestration.note.
      expect('runs' in health.orchestration).toBe(false)
      expect('note' in health.orchestration).toBe(false)

      // No withheld process/HTTP/internal-ledger fields or secrets appear anywhere in serialized output.
      for (const payload of [health, pipeline]) {
        const serialized = JSON.stringify(payload)
        for (const token of WITHHELD_TOKENS) {
          expect(serialized).not.toContain(token)
        }
      }

      seenReadiness.add(health.readiness.status)
      seenDatabase.add(health.readiness.checks.database)
      seenPubCheck.add(health.readiness.checks.publication)
      if (health.publication.reason) seenPubReason.add(health.publication.reason)
      seenOptional.add(health.components.catalog)
      seenOptional.add(health.components.quality_inventory)
      seenLab.add(health.components.forecasting_lab)
      seenCopilot.add(health.components.copilot)
      seenAvailability.add(health.quality.availability)
      seenAvailability.add(pipeline.dbt_evidence.availability)
      if (pipeline.dbt_evidence.last_run) seenCompleteness.add(pipeline.dbt_evidence.last_run.completeness)
      seenLedgerState.add(health.orchestration.state)
      if (health.orchestration.reason) seenLedgerReason.add(health.orchestration.reason)
      seenAttribution.add(health.orchestration.current_publication.attribution)
      seenAttribution.add(pipeline.orchestration.current_publication.attribution)

      for (const run of pipeline.orchestration.runs) {
        seenRunState.add(run.state)
        seenSource.add(run.source)
        if (run.outcome) seenOutcome.add(run.outcome)
        seenSupervision.add(run.supervision)
        seenAwaiting.add(run.awaiting_recovery)
        for (const attempt of run.attempts) {
          seenAttemptState.add(attempt.state)
          seenStage.add(attempt.stage)
          if (attempt.result) seenAttemptResult.add(attempt.result)
        }
      }
    }

    expect([...seenReadiness].sort()).toEqual([...OPERATIONS_READINESS_STATUSES].sort())
    expect([...seenDatabase].sort()).toEqual([...OPERATIONS_DATABASE_STATES].sort())
    expect([...seenPubCheck].sort()).toEqual([...OPERATIONS_PUBLICATION_CHECK_STATES].sort())
    expect([...seenPubReason].sort()).toEqual([...OPERATIONS_PUBLICATION_REASONS].sort())
    expect([...seenOptional].sort()).toEqual([...OPERATIONS_OPTIONAL_COMPONENT_STATES].sort())
    expect([...seenLab].sort()).toEqual([...OPERATIONS_LAB_STATES].sort())
    expect([...seenCopilot].sort()).toEqual([...OPERATIONS_COPILOT_STATES].sort())
    expect([...seenAvailability].sort()).toEqual([...OPERATIONS_EVIDENCE_AVAILABILITIES].sort())
    expect([...seenCompleteness].sort()).toEqual([...OPERATIONS_COMPLETENESS].sort())
    expect([...seenLedgerState].sort()).toEqual([...OPERATIONS_LEDGER_STATES].sort())
    expect([...seenLedgerReason].sort()).toEqual([...OPERATIONS_LEDGER_REASONS].sort())
    expect([...seenAttribution].sort()).toEqual([...OPERATIONS_ATTRIBUTIONS].sort())
    expect([...seenRunState].sort()).toEqual([...OPERATIONS_RUN_STATES].sort())
    expect([...seenAttemptState].sort()).toEqual([...OPERATIONS_ATTEMPT_STATES].sort())
    expect([...seenStage].sort()).toEqual([...OPERATIONS_STAGES].sort())
    expect([...seenSource].sort()).toEqual([...OPERATIONS_SOURCES].sort())
    expect([...seenOutcome].sort()).toEqual([...OPERATIONS_OUTCOMES].sort())
    expect([...seenAttemptResult].sort()).toEqual([...OPERATIONS_ATTEMPT_RESULTS].sort())
    expect([...seenSupervision].sort()).toEqual([...OPERATIONS_SUPERVISION_STATES].sort())
    expect(seenAwaiting).toEqual(new Set([true, false, null]))
  })

  test('error scenarios surface Operations ApiError codes and slow scenario honours AbortSignal', async () => {
    const expected: Record<(typeof OPERATIONS_ERROR_SCENARIOS)[number], [number, string]> = {
      disabled: [404, 'NOT_FOUND'],
      validation_error: [422, 'VALIDATION_ERROR'],
      method_not_allowed: [405, 'METHOD_NOT_ALLOWED'],
      internal_error: [500, 'INTERNAL_ERROR'],
    }
    for (const scenario of OPERATIONS_ERROR_SCENARIOS) {
      const [status, code] = expected[scenario]
      await expect(api(scenario).getHealth()).rejects.toMatchObject({ status, code })
      await expect(api(scenario).getPipeline()).rejects.toMatchObject({ status, code })
    }

    const controller = new AbortController()
    const pending = createMockOperationsApi('slow').getHealth(controller.signal)
    controller.abort()
    await expect(pending).rejects.toThrow(/Aborted/)
  })
})

describe('strict schema enforcement and extra-field rejection', () => {
  test('rejects extra fields on health, pipeline, nested models, and withheld metrics', () => {
    const healthWithProcess = { ...buildOperationsHealthFixture(), process: { uptime_seconds: 1 } }
    expect(errMsg(() => parseOperationsHealth(healthWithProcess))).toContain('unexpected field process')

    const healthWithRuns = buildOperationsHealthFixture()
    ;(healthWithRuns.orchestration as unknown as Record<string, unknown>).runs = []
    expect(errMsg(() => parseOperationsHealth(healthWithRuns))).toContain('unexpected field runs')

    const healthWithNote = buildOperationsHealthFixture()
    ;(healthWithNote.orchestration as unknown as Record<string, unknown>).note = 'leak'
    expect(errMsg(() => parseOperationsHealth(healthWithNote))).toContain('unexpected field note')

    const pipeWithExtraModelKey = buildOperationsPipelineFixture()
    ;(pipeWithExtraModelKey.dbt_evidence.last_run!.models as unknown as Record<string, unknown>).injected = 1
    expect(errMsg(() => parseOperationsPipeline(pipeWithExtraModelKey))).toContain('unexpected field injected')

    const pipeMissingNote = buildOperationsPipelineFixture()
    delete (pipeMissingNote.orchestration as unknown as Record<string, unknown>).note
    expect(errMsg(() => parseOperationsPipeline(pipeMissingNote))).toContain('missing field note')
  })

  test('validates OperationsErrorBody for all four codes and rejects unknown codes or extra keys', () => {
    for (const code of OPERATIONS_ERROR_CODES) {
      expect(
        parseOperationsError({
          error: { code, message: 'Message.', request_id: '7f1c2d3e4b5a69788796a5b4c3d2e1f0' },
        }).error.code,
      ).toBe(code)
    }
    expect(
      errMsg(() =>
        parseOperationsError({ error: { code: 'DATA_UNAVAILABLE', message: 'No.', request_id: 'abc' } }),
      ),
    ).toContain('unknown value')
    expect(
      errMsg(() =>
        parseOperationsError({ error: { code: 'NOT_FOUND', message: 'No.', request_id: 'abc', extra: true } }),
      ),
    ).toContain('unexpected field extra')
  })
})

describe('microsecond timestamp accuracy and non-atomicity', () => {
  test('accepts equivalent timezone offsets as the same instant and rejects 1-microsecond drift within one response', () => {
    // Equivalent offsets across light-probe fields and tied publication attribution pass.
    const h = buildOperationsHealthFixture()
    h.readiness.observed_at = '2026-05-01T14:00:10.123456+02:00'
    h.publication.observed_at = '2026-05-01T12:00:10.123456Z'
    h.components.observed_at = '2026-05-01T12:59:45.654321+01:00'
    h.quality.observed_at = '2026-05-01T11:59:45.654321Z'
    h.orchestration.current_publication.published_at = '2026-05-01T06:55:00.123456-05:00'
    expect(parseOperationsHealth(h).publication.observed_at).toBe('2026-05-01T12:00:10.123456Z')

    // One-microsecond difference in published_at (collapsed to equal ms by Date.parse) is rejected on tied attribution.
    const badHealth = buildOperationsHealthFixture()
    badHealth.publication.published_at = '2026-05-01T11:55:00.123456Z'
    badHealth.orchestration.current_publication.published_at = '2026-05-01T11:55:00.123457Z'
    expect(Date.parse(badHealth.publication.published_at)).toBe(
      Date.parse(badHealth.orchestration.current_publication.published_at),
    )
    expect(errMsg(() => parseOperationsHealth(badHealth))).toContain('microsecond precision')

    // One-microsecond difference between readiness.observed_at and publication.observed_at is rejected.
    const badLight = buildOperationsHealthFixture()
    badLight.readiness.observed_at = '2026-05-01T12:00:10.123456Z'
    badLight.publication.observed_at = '2026-05-01T12:00:10.123457Z'
    expect(errMsg(() => parseOperationsHealth(badLight))).toContain('light probe instant')
  })

  test('rejects invalid RFC 3339 timestamps (missing offset, bad calendar date, >6 fractional digits)', () => {
    for (const stamp of [
      '2026-05-01T12:00:00',
      '2026-05-01 12:00:00Z',
      '2026-02-30T12:00:00Z',
      '2026-05-01T12:00:00.1234567Z',
    ]) {
      const h = buildOperationsHealthFixture()
      h.generated_at = stamp
      expect(errMsg(() => parseOperationsHealth(h))).toContain('RFC 3339')
    }
  })

  test('preserves independent cache observed_at instants and never merges /health and /pipeline into an atomic snapshot', async () => {
    // Healthy fixture intentionally carries distinct observed_at per cache (light, heavy, orchestration).
    const health = parseOperationsHealth(buildOperationsHealthFixture('healthy'))
    const pipeline = parseOperationsPipeline(buildOperationsPipelineFixture('healthy'))
    expect(sameInstant(health.readiness.observed_at, health.components.observed_at)).toBe(false)
    expect(sameInstant(health.readiness.observed_at, health.orchestration.observed_at)).toBe(false)
    expect(sameInstant(pipeline.publication.observed_at, pipeline.dbt_evidence.observed_at)).toBe(false)
    expect(sameInstant(pipeline.publication.observed_at, pipeline.orchestration.observed_at)).toBe(false)

    // Split scenario: /health and /pipeline observe republications 1 microsecond apart.
    const splitHealth = await api('split_responses_drifted').getHealth()
    const splitPipe = await api('split_responses_drifted').getPipeline()
    const cmp = compareOperationsPublications(publicationIdentityOf(splitHealth), publicationIdentityOf(splitPipe))
    expect(cmp.status).toBe('different_publication')
    if (cmp.status === 'different_publication') {
      expect(cmp.fields).toEqual(['published_at'])
      expect(cmp.observed_at).toEqual([splitHealth.publication.observed_at, splitPipe.publication.observed_at])
    }

    // Same publication observed at two different times reports same_observation_instant: false.
    const laterPipe = buildOperationsPipelineFixture('healthy')
    laterPipe.publication.observed_at = '2026-05-01T12:00:19.000000Z'
    const samePub = compareOperationsPublications(
      publicationIdentityOf(health),
      publicationIdentityOf(parseOperationsPipeline(laterPipe)),
    )
    expect(samePub).toEqual({
      status: 'same_publication',
      dataset_version: health.publication.dataset_version,
      published_at: health.publication.published_at,
      observed_at: [health.publication.observed_at, '2026-05-01T12:00:19.000000Z'],
      same_observation_instant: false,
    })

    // Two unavailable publications are never treated as matching.
    const missingA = parseOperationsHealth(buildOperationsHealthFixture('not_ready_missing_publication'))
    const missingB = parseOperationsPipeline(buildOperationsPipelineFixture('not_ready_missing_publication'))
    expect(
      compareOperationsPublications(publicationIdentityOf(missingA), publicationIdentityOf(missingB)).status,
    ).toBe('unknown')
  })
})

describe('bounded 50-run window, 10-run response limit, and attempt invariants', () => {
  test('enforces exact 50-run window bound and 10-run response bound', () => {
    const truncated = parseOperationsPipeline(buildOperationsPipelineFixture('window_truncated_outside_window'))
    expect(truncated.orchestration.window).toEqual({
      max_runs: OPERATIONS_WINDOW_MAX_RUNS,
      runs: OPERATIONS_WINDOW_MAX_RUNS,
      truncated: true,
    })
    expect(truncated.orchestration.runs).toHaveLength(OPERATIONS_RESPONSE_MAX_RUNS)

    // max_runs != 50 rejected.
    const badMax = buildOperationsPipelineFixture('healthy')
    badMax.orchestration.window!.max_runs = 51
    expect(errMsg(() => parseOperationsPipeline(badMax))).toContain('max_runs')

    // truncated=true when window.runs < 50 rejected.
    const badTrunc = buildOperationsPipelineFixture('healthy')
    badTrunc.orchestration.window!.truncated = true
    expect(errMsg(() => parseOperationsPipeline(badTrunc))).toContain('truncated window')

    // > 10 runs in response rejected.
    const tooManyRuns = buildOperationsPipelineFixture('window_truncated_outside_window')
    tooManyRuns.orchestration.runs.push({ ...tooManyRuns.orchestration.runs[9], run_id: 50 })
    expect(errMsg(() => parseOperationsPipeline(tooManyRuns))).toContain('at most 10')

    // Fewer runs than min(10, window.runs) rejected.
    const tooFewRuns = buildOperationsPipelineFixture('window_truncated_outside_window')
    tooFewRuns.orchestration.runs.pop()
    expect(errMsg(() => parseOperationsPipeline(tooFewRuns))).toContain('expected 10 runs')

    // Non-descending run_id order rejected.
    const badOrder = buildOperationsPipelineFixture('window_truncated_outside_window')
    ;[badOrder.orchestration.runs[0], badOrder.orchestration.runs[1]] = [
      badOrder.orchestration.runs[1],
      badOrder.orchestration.runs[0],
    ]
    expect(errMsg(() => parseOperationsPipeline(badOrder))).toContain('strictly descending')
  })

  test('enforces totals sum, recovered bound, and attempt limits (3 ingest + 2 publish <= 5)', () => {
    const badTotals = buildOperationsHealthFixture('healthy')
    badTotals.orchestration.totals!.failed = 1
    expect(errMsg(() => parseOperationsHealth(badTotals))).toContain('sum to window.runs')

    const badRecovered = buildOperationsHealthFixture('healthy')
    badRecovered.orchestration.totals!.recovered = 2
    expect(errMsg(() => parseOperationsHealth(badRecovered))).toContain('recovered')

    const badScope = buildOperationsHealthFixture('healthy')
    ;(badScope.orchestration.totals as unknown as Record<string, unknown>).scope = 'lifetime'
    expect(errMsg(() => parseOperationsHealth(badScope))).toContain('unknown value')

    // 6 attempts (> 5) rejected.
    const tooManyAttempts = buildOperationsPipelineFixture('healthy')
    const baseAttempt = tooManyAttempts.orchestration.runs[0].attempts[0]
    tooManyAttempts.orchestration.runs[0].attempts = Array.from({ length: 6 }, (_, i) => ({
      ...baseAttempt,
      attempt: (i % 3) + 1,
    }))
    expect(errMsg(() => parseOperationsPipeline(tooManyAttempts))).toContain('at most 5')

    // Duplicate (stage, attempt) rejected.
    const dupAttempt = buildOperationsPipelineFixture('healthy')
    dupAttempt.orchestration.runs[0].attempts.push({ ...dupAttempt.orchestration.runs[0].attempts[0] })
    expect(errMsg(() => parseOperationsPipeline(dupAttempt))).toContain('duplicate attempt')

    // publish attempt > 2 rejected.
    const badPublishAttempt = buildOperationsPipelineFixture('healthy')
    badPublishAttempt.orchestration.runs[0].attempts[1].attempt = 3
    expect(errMsg(() => parseOperationsPipeline(badPublishAttempt))).toContain('attempt')
  })

  test('validates all 21 accepted error classes and fails closed on unknown error_class', () => {
    for (const errorClass of OPERATIONS_ERROR_CLASSES) {
      const p = buildOperationsPipelineFixture('active_run_held')
      const failedRun = p.orchestration.runs.find((r) => r.state === 'failed')!
      failedRun.error_class = errorClass
      failedRun.attempts[0].error_class = errorClass
      expect(parseOperationsPipeline(p).orchestration.runs.find((r) => r.state === 'failed')!.error_class).toBe(
        errorClass,
      )
    }

    const unknownErr = buildOperationsPipelineFixture('active_run_held')
    unknownErr.orchestration.runs.find((r) => r.state === 'failed')!.error_class =
      'unknown_future_error' as unknown as OperationsPipeline['orchestration']['runs'][number]['error_class']
    expect(errMsg(() => parseOperationsPipeline(unknownErr))).toContain('unknown value')
  })
})

describe('active run supervision, clock steps, and epistemic state distinction', () => {
  test('never relabels lost-supervision running runs as interrupted and enforces grace semantics', () => {
    const awaiting = parseOperationsPipeline(buildOperationsPipelineFixture('active_run_awaiting_recovery'))
    expect(awaiting.orchestration.active_run?.state).toBe('running')
    expect(awaiting.orchestration.active_run?.supervision).toBe('not_held')
    expect(awaiting.orchestration.active_run?.awaiting_recovery).toBe(true)
    expect(activeRunSupervisionEpistemicState(awaiting.orchestration.active_run!)).toBe('observed')

    const young = parseOperationsPipeline(buildOperationsPipelineFixture('active_run_young_grace'))
    expect(young.orchestration.active_run?.awaiting_recovery).toBeNull()
    expect(activeRunSupervisionEpistemicState(young.orchestration.active_run!)).toBe('unknown')

    const unknownSup = parseOperationsPipeline(buildOperationsPipelineFixture('active_run_unknown_supervision'))
    expect(unknownSup.orchestration.active_run?.awaiting_recovery).toBeNull()
    expect(activeRunSupervisionEpistemicState(unknownSup.orchestration.active_run!)).toBe('unknown')

    // Wrong awaiting_recovery for not_held past grace rejected.
    const badAwaiting = buildOperationsHealthFixture('active_run_awaiting_recovery')
    badAwaiting.orchestration.active_run!.awaiting_recovery = false
    expect(errMsg(() => parseOperationsHealth(badAwaiting))).toContain('awaiting_recovery')

    // Older running run behind a newer succeeded run validly has active_run: null.
    const olderRunning = buildOperationsPipelineFixture('active_run_held')
    const [activeRun, succeededRun, ...rest] = olderRunning.orchestration.runs
    olderRunning.orchestration.runs = [
      { ...succeededRun, run_id: 7 },
      { ...activeRun, run_id: 6 },
      ...rest,
    ]
    olderRunning.orchestration.active_run = null
    expect(parseOperationsPipeline(olderRunning).orchestration.active_run).toBeNull()
  })

  test('accepts clock-stepped null duration_seconds/elapsed_seconds and rejects negative numbers', () => {
    const clockStep = buildOperationsPipelineFixture('active_run_held')
    const failed = clockStep.orchestration.runs.find((r) => r.state === 'failed')!
    failed.finished_at = '2026-05-01T11:09:59.000000Z' // precedes started_at 11:10:00
    failed.duration_seconds = null
    failed.attempts[0].finished_at = '2026-05-01T11:09:59.500000Z'
    failed.attempts[0].duration_seconds = null
    clockStep.orchestration.runs[0].elapsed_seconds = null
    clockStep.orchestration.active_run!.elapsed_seconds = null
    expect(parseOperationsPipeline(clockStep).orchestration.runs[0].elapsed_seconds).toBeNull()

    const badNeg = buildOperationsPipelineFixture('healthy')
    badNeg.dbt_evidence.last_run!.duration_seconds = -1
    expect(errMsg(() => parseOperationsPipeline(badNeg))).toContain('non-negative finite number')

    const badDbtOrder = buildOperationsPipelineFixture('healthy')
    badDbtOrder.dbt_evidence.last_run!.recorded_at = '2026-05-01T11:48:00.000000Z'
    expect(errMsg(() => parseOperationsPipeline(badDbtOrder))).toContain('recorded_at cannot precede started_at')
  })

  test('distinguishes observed, historical, unknown, and unavailable evidence across all sections', () => {
    const healthy = parseOperationsHealth(buildOperationsHealthFixture('healthy'))
    const healthyPipe = parseOperationsPipeline(buildOperationsPipelineFixture('healthy'))
    expect(publicationEpistemicState(healthy.publication)).toBe('observed')
    expect(readinessPublicationEpistemicState(healthy.readiness.checks.publication)).toBe('observed')
    expect(retainedEvidenceEpistemicState(healthy.quality)).toBe('historical')
    expect(retainedEvidenceEpistemicState(healthyPipe.dbt_evidence)).toBe('historical')
    expect(orchestrationEpistemicState(healthy.orchestration)).toBe('observed')

    const dbFailed = parseOperationsHealth(buildOperationsHealthFixture('not_ready_db_failed'))
    expect(publicationEpistemicState(dbFailed.publication)).toBe('unknown')
    expect(readinessPublicationEpistemicState(dbFailed.readiness.checks.publication)).toBe('unknown')
    expect(retainedEvidenceEpistemicState(dbFailed.quality)).toBe('unavailable')
    expect(orchestrationEpistemicState(dbFailed.orchestration)).toBe('unavailable')

    const missingPub = parseOperationsHealth(buildOperationsHealthFixture('not_ready_missing_publication'))
    expect(publicationEpistemicState(missingPub.publication)).toBe('unavailable')
    expect(readinessPublicationEpistemicState(missingPub.readiness.checks.publication)).toBe('unavailable')
    expect(orchestrationEpistemicState(missingPub.orchestration)).toBe('observed')

    // Sanity check on instantMicros reuse.
    expect(instantMicros(healthy.publication.published_at)).toBeDefined()
  })

  test('rejects contradictory readiness, quality check counts, and attribution states', () => {
    const badReady = buildOperationsHealthFixture('healthy')
    badReady.readiness.status = 'degraded'
    expect(errMsg(() => parseOperationsHealth(badReady))).toContain('disagrees with checks')

    const badQualitySum = buildOperationsHealthFixture('healthy')
    badQualitySum.quality.by_status!.passed = 58
    expect(errMsg(() => parseOperationsHealth(badQualitySum))).toContain('do not sum to declared')

    const badQualityExec = buildOperationsHealthFixture('healthy')
    badQualityExec.quality.coverage!.executed = 58
    expect(errMsg(() => parseOperationsHealth(badQualityExec))).toContain('passed + failed + errored')

    const badIsCurrent = buildOperationsPipelineFixture('publication_changed')
    badIsCurrent.orchestration.runs[0].publication!.is_current = true
    expect(errMsg(() => parseOperationsPipeline(badIsCurrent))).toContain('is_current must be null')

    const badOutside = buildOperationsHealthFixture('healthy')
    badOutside.orchestration.current_publication = {
      attribution: 'outside_window',
      run_id: null,
      dataset_version: badOutside.publication.dataset_version,
      published_at: badOutside.publication.published_at,
    }
    expect(errMsg(() => parseOperationsHealth(badOutside))).toContain('outside_window requires a truncated window')

    // Type-level check ensuring OperationsHealth remains assignable after parsing.
    const parsed: OperationsHealth = parseOperationsHealth(buildOperationsHealthFixture('healthy'))
    expect(parsed.readiness.status).toBe('ready')
  })
})

describe('Operations HTTP transport, error mapping, cancellation, and real vs mock isolation', () => {
  const jsonRes = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    Promise.resolve(new Response(JSON.stringify(body), { status, headers }))

  const errBody = (code: string, message: string, request_id: string) => ({
    error: { code, message, request_id },
  })

  test('calls exact DP-06E endpoint URLs with no query parameters and CORS-simple Accept header', async () => {
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      void init
      if (url.endsWith(OPERATIONS_HEALTH_PATH)) return jsonRes(200, buildOperationsHealthFixture('healthy'))
      return jsonRes(200, buildOperationsPipelineFixture('healthy'))
    })
    const client = validatedOperations(createHttpOperationsApi('http://localhost:8000///', fetchMock as unknown as typeof fetch))

    const health = await client.getHealth()
    const pipeline = await client.getPipeline()
    expect(health.readiness.status).toBe('ready')
    expect(pipeline.orchestration.runs).toHaveLength(1)

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://localhost:8000/api/v1/operations/health')
    expect(fetchMock.mock.calls[1]?.[0]).toBe('http://localhost:8000/api/v1/operations/pipeline')
    // The transport always passes its own deadline signal (DP8-07), even when the caller supplies none.
    expect(fetchMock.mock.calls[0]?.[1]).toEqual({ headers: { Accept: 'application/json' }, signal: expect.any(AbortSignal) })
    expect(fetchMock.mock.calls[1]?.[1]).toEqual({ headers: { Accept: 'application/json' }, signal: expect.any(AbortSignal) })
  })

  test('maps structured Operations errors, default-disabled 404s, request IDs, network errors, and unreadable 200s', async () => {
    // Structured DP-06E 404 NOT_FOUND (default-disabled backend).
    const c404 = createHttpOperationsApi(
      'http://x',
      (() =>
        jsonRes(404, errBody('NOT_FOUND', 'No such route.', 'ops-404'), { 'X-Request-ID': 'ops-404' })) as unknown as typeof fetch,
    )
    await expect(c404.getHealth()).rejects.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
      message: 'No such route.',
      requestId: 'ops-404',
      unavailable: false,
    })

    // Generic FastAPI 404 without OperationsErrorBody still maps to 404 NOT_FOUND and preserves X-Request-ID header.
    const c404Generic = createHttpOperationsApi(
      'http://x',
      (() => jsonRes(404, { detail: 'Not Found' }, { 'X-Request-ID': 'hdr-404' })) as unknown as typeof fetch,
    )
    await expect(c404Generic.getPipeline()).rejects.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
      requestId: 'hdr-404',
    })

    // 405 METHOD_NOT_ALLOWED kept on 405, downgraded to INTERNAL_ERROR if misreported on 500.
    const c405 = createHttpOperationsApi(
      'http://x',
      (() => jsonRes(405, errBody('METHOD_NOT_ALLOWED', 'Only GET is supported.', 'ops-405'))) as unknown as typeof fetch,
    )
    await expect(c405.getHealth()).rejects.toMatchObject({
      status: 405,
      code: 'METHOD_NOT_ALLOWED',
      requestId: 'ops-405',
    })

    const c500Mna = createHttpOperationsApi(
      'http://x',
      (() => jsonRes(500, errBody('METHOD_NOT_ALLOWED', 'Wrong status.', 'ops-500'))) as unknown as typeof fetch,
    )
    await expect(c500Mna.getHealth()).rejects.toMatchObject({
      status: 500,
      code: 'INTERNAL_ERROR',
      requestId: 'ops-500',
    })

    // 422 VALIDATION_ERROR and 500 INTERNAL_ERROR.
    const c422 = createHttpOperationsApi(
      'http://x',
      (() =>
        jsonRes(422, errBody('VALIDATION_ERROR', 'This route takes no query parameters.', 'ops-422'))) as unknown as typeof fetch,
    )
    await expect(c422.getPipeline()).rejects.toMatchObject({
      status: 422,
      code: 'VALIDATION_ERROR',
      requestId: 'ops-422',
    })

    // Non-Operations error code (e.g. proxy 503 DATA_UNAVAILABLE) is not accepted as an Operations error code, preserving requestId.
    const c503 = createHttpOperationsApi(
      'http://x',
      (() => jsonRes(503, errBody('DATA_UNAVAILABLE', 'Proxy error.', 'ops-503'))) as unknown as typeof fetch,
    )
    await expect(c503.getHealth()).rejects.toMatchObject({
      status: 503,
      code: 'INTERNAL_ERROR',
      requestId: 'ops-503',
    })

    // Network failure becomes NETWORK_ERROR.
    const cNet = createHttpOperationsApi(
      'http://x',
      (() => Promise.reject(new TypeError('Failed to fetch'))) as unknown as typeof fetch,
    )
    await expect(cNet.getHealth()).rejects.toMatchObject({
      status: 0,
      code: 'NETWORK_ERROR',
      unavailable: true,
    })

    // Unreadable 200 response becomes BAD_RESPONSE preserving X-Request-ID.
    const cBadJson = createHttpOperationsApi(
      'http://x',
      (() => Promise.resolve(new Response('not-json', { status: 200, headers: { 'X-Request-ID': 'hdr-bad' } }))) as unknown as typeof fetch,
    )
    await expect(cBadJson.getHealth()).rejects.toMatchObject({
      status: 200,
      code: 'BAD_RESPONSE',
      requestId: 'hdr-bad',
    })

    // Malformed JSON-object 200 responses that fail schema/invariant validation preserve X-Request-ID without mutating the body.
    const malformedHealth = { ...buildOperationsHealthFixture('healthy'), unexpected_extra: true }
    const vMalformedHealth = validatedOperations(
      createHttpOperationsApi(
        'http://x',
        (() => jsonRes(200, malformedHealth, { 'X-Request-ID': 'hdr-malformed-health' })) as unknown as typeof fetch,
      ),
    )
    await expect(vMalformedHealth.getHealth()).rejects.toMatchObject({
      status: 200,
      code: 'BAD_RESPONSE',
      requestId: 'hdr-malformed-health',
    })

    const malformedPipeline = buildOperationsPipelineFixture('healthy')
    malformedPipeline.orchestration.totals!.failed = 99
    const vMalformedPipeline = validatedOperations(
      createHttpOperationsApi(
        'http://x',
        (() => jsonRes(200, malformedPipeline, { 'X-Request-ID': 'hdr-malformed-pipeline' })) as unknown as typeof fetch,
      ),
    )
    await expect(vMalformedPipeline.getPipeline()).rejects.toMatchObject({
      status: 200,
      code: 'BAD_RESPONSE',
      requestId: 'hdr-malformed-pipeline',
    })

    // Blank X-Request-ID normalizes to undefined on malformed 200 responses.
    const vBlankHeader = validatedOperations(
      createHttpOperationsApi(
        'http://x',
        (() => jsonRes(200, { broken: true }, { 'X-Request-ID': '   ' })) as unknown as typeof fetch,
      ),
    )
    await expect(vBlankHeader.getPipeline()).rejects.toMatchObject({
      status: 200,
      code: 'BAD_RESPONSE',
      requestId: undefined,
    })

    // Valid 200 with X-Request-ID validates cleanly and adds zero extra own keys to the raw or parsed payload.
    const rawValid = await createHttpOperationsApi(
      'http://x',
      (() => jsonRes(200, buildOperationsPipelineFixture('healthy'), { 'X-Request-ID': 'hdr-valid-pipe' })) as unknown as typeof fetch,
    ).getPipeline()
    expect(Object.keys(rawValid as object).sort()).toEqual([
      'dbt_evidence',
      'evidence_legend',
      'generated_at',
      'orchestration',
      'publication',
    ])
    expect(parseOperationsPipeline(rawValid).orchestration.runs).toHaveLength(1)
  })

  test('drops successful responses arriving after cancellation in HTTP transport and validatedOperations', async () => {
    // 1. Pre-aborted signal never invokes fetch.
    const fetchNever = vi.fn()
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(
      createHttpOperationsApi('http://x', fetchNever as unknown as typeof fetch).getHealth(preAborted.signal),
    ).rejects.toThrow(/Aborted/)
    expect(fetchNever).not.toHaveBeenCalled()

    // 2. fetch resolves with 200 OK after the signal was aborted.
    let resolveFetch!: (res: Response) => void
    const lateFetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve
        }),
    )
    const ctl1 = new AbortController()
    const pending1 = validatedOperations(
      createHttpOperationsApi('http://x', lateFetch as unknown as typeof fetch),
    ).getHealth(ctl1.signal)
    ctl1.abort()
    resolveFetch(new Response(JSON.stringify(buildOperationsHealthFixture('healthy')), { status: 200 }))
    await expect(pending1).rejects.toThrow(/Aborted/)

    // 3. res.json() resolves after cancellation.
    let resolveJson!: (v: unknown) => void
    const lateJsonFetch = vi.fn(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: () =>
          new Promise<unknown>((resolve) => {
            resolveJson = resolve
          }),
      } as unknown as Response),
    )
    const ctl2 = new AbortController()
    const pending2 = createHttpOperationsApi('http://x', lateJsonFetch as unknown as typeof fetch).getPipeline(
      ctl2.signal,
    )
    await vi.waitFor(() => expect(resolveJson).toBeTypeOf('function'))
    ctl2.abort()
    resolveJson(buildOperationsPipelineFixture('healthy'))
    await expect(pending2).rejects.toThrow(/Aborted/)

    // 4. Custom transport ignoring signal still rejected by validatedOperations after abort.
    let resolveRaw!: (v: unknown) => void
    const ctl3 = new AbortController()
    const pending3 = validatedOperations({
      getHealth: () =>
        new Promise<unknown>((resolve) => {
          resolveRaw = resolve
        }),
      getPipeline: () => Promise.resolve(buildOperationsPipelineFixture('healthy')),
    }).getHealth(ctl3.signal)
    ctl3.abort()
    resolveRaw(buildOperationsHealthFixture('healthy'))
    await expect(pending3).rejects.toThrow(/Aborted/)
  })

  test('real mode ignores fixture scenario params and never falls back to fixtures on 404 or network errors', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { code: 'NOT_FOUND', message: 'No such route.', request_id: 'real-404' } }),
          { status: 404, headers: { 'X-Request-ID': 'real-404' } },
        ),
      )
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))

    try {
      const setup = createApi(
        { VITE_API_MODE: 'real', VITE_API_BASE_URL: 'http://real-api.test' },
        '?scenario=active_run_awaiting_recovery',
      )
      expect(setup.mode).toBe('real')

      await expect(setup.operations.getHealth()).rejects.toMatchObject({
        status: 404,
        code: 'NOT_FOUND',
        requestId: 'real-404',
      })
      await expect(setup.operations.getPipeline()).rejects.toMatchObject({
        status: 0,
        code: 'NETWORK_ERROR',
      })

      expect(fetchSpy).toHaveBeenCalledTimes(2)
      expect(fetchSpy.mock.calls[0]?.[0]).toBe('http://real-api.test/api/v1/operations/health')
      expect(fetchSpy.mock.calls[1]?.[0]).toBe('http://real-api.test/api/v1/operations/pipeline')
    } finally {
      fetchSpy.mockRestore()
    }
  })

  test('mock mode honours Operations scenario params and ignores unrelated workspace scenarios gracefully', async () => {
    const awaiting = createApi({}, '?scenario=active_run_awaiting_recovery')
    expect(awaiting.mode).toBe('mock')
    expect((await awaiting.operations.getHealth()).orchestration.active_run?.awaiting_recovery).toBe(true)

    await expect(createApi({}, '?scenario=disabled').operations.getHealth()).rejects.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
    })

    // Unrelated Overview/Catalog/Quality scenarios default cleanly to healthy without breaking Operations.
    expect((await createApi({}, '?scenario=empty').operations.getHealth()).readiness.status).toBe('ready')
    expect((await createApi({}, '?scenario=not_retained').operations.getPipeline()).dbt_evidence.availability).toBe(
      'retained',
    )
  })
})

describe('Operations request deadline (DP8-07)', () => {
  const OK = (): Response => new Response(JSON.stringify(buildOperationsHealthFixture('healthy')), { status: 200 })
  const client = (f: unknown) => createHttpOperationsApi('http://x', f as typeof fetch)
  const never = <T,>() => new Promise<T>(() => {})
  const stalledBody = () => ({ ok: true, status: 200, headers: new Headers(), json: never }) as unknown as Response

  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  test('pins the 30 second budget: three times the worst outage response seen in the audit', () => {
    expect(OPERATIONS_REQUEST_DEADLINE_MS).toBe(30_000)
  })

  test('stalled response headers fail with a timeout, abort the request and clear the timer', async () => {
    let seen: AbortSignal | undefined
    const f = vi.fn((_u: string, init: RequestInit) => { seen = init.signal ?? undefined; return never<Response>() })
    const p = client(f).getHealth()
    const assertion = expect(p).rejects.toMatchObject({ name: 'Error', code: 'REQUEST_TIMEOUT', status: 0, unavailable: true, message: expect.stringMatching(/30 seconds/) })
    await vi.advanceTimersByTimeAsync(29_999)
    expect(seen?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await assertion
    expect(seen?.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  test('a stalled body is covered by the same deadline', async () => {
    const p = client(() => Promise.resolve(stalledBody())).getPipeline()
    const assertion = expect(p).rejects.toBeInstanceOf(ApiError)
    await vi.advanceTimersByTimeAsync(30_000)
    await assertion
    await expect(p).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' })
    expect(vi.getTimerCount()).toBe(0)
  })

  test('a slow valid response inside the deadline succeeds, headers and body combined', async () => {
    const f = () => new Promise<Response>((resolve) => setTimeout(() => resolve({
      ok: true, status: 200, headers: new Headers(),
      json: () => new Promise((r) => setTimeout(() => r(buildOperationsHealthFixture('healthy')), 14_000)),
    } as unknown as Response), 15_000))
    const p = validatedOperations(client(f)).getHealth()
    await vi.advanceTimersByTimeAsync(29_000)
    await expect(p).resolves.toMatchObject({ readiness: { status: 'ready' } })
    expect(vi.getTimerCount()).toBe(0)
  })

  test('slow headers plus slow body that together pass the deadline time out', async () => {
    const f = () => new Promise<Response>((resolve) => setTimeout(() => resolve({
      ok: true, status: 200, headers: new Headers(),
      json: () => new Promise((r) => setTimeout(() => r(buildOperationsHealthFixture('healthy')), 20_000)),
    } as unknown as Response), 15_000))
    const p = client(f).getHealth()
    const assertion = expect(p).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' })
    await vi.advanceTimersByTimeAsync(30_000)
    await assertion
  })

  test('explicit cancellation stays an AbortError, not a timeout, and clears the timer', async () => {
    const ctl = new AbortController()
    const p = client(() => never<Response>()).getHealth(ctl.signal)
    const assertion = expect(p).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(5_000)
    ctl.abort()
    await assertion
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(60_000)
    await expect(p).rejects.not.toBeInstanceOf(ApiError)
  })

  test('cancelling while the body is stalled is also an AbortError', async () => {
    const ctl = new AbortController()
    const p = client(() => Promise.resolve(stalledBody())).getHealth(ctl.signal)
    const assertion = expect(p).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(1_000)
    ctl.abort()
    await assertion
    expect(vi.getTimerCount()).toBe(0)
  })

  test('a response arriving after the timeout cannot revive the request, and a fresh call succeeds', async () => {
    let late!: (r: Response) => void
    const f = vi.fn()
      .mockImplementationOnce(() => new Promise<Response>((r) => { late = r }))
      .mockImplementation(() => Promise.resolve(OK()))
    const c = validatedOperations(client(f))
    const first = c.getHealth()
    const assertion = expect(first).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' })
    await vi.advanceTimersByTimeAsync(30_000)
    await assertion
    late(OK())
    await vi.advanceTimersByTimeAsync(0)
    await expect(first).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' })
    await expect(c.getHealth()).resolves.toMatchObject({ readiness: { status: 'ready' } })
    expect(f).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  test('each request has its own deadline: a stalled health call never delays a prompt pipeline call', async () => {
    const f = (url: string) => (url.endsWith(OPERATIONS_HEALTH_PATH) ? never<Response>() : Promise.resolve(new Response(JSON.stringify(buildOperationsPipelineFixture('healthy')), { status: 200 })))
    const c = client(f)
    const health = c.getHealth()
    const healthAssertion = expect(health).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' })
    await expect(c.getPipeline()).resolves.toBeTruthy()
    await vi.advanceTimersByTimeAsync(30_000)
    await healthAssertion
  })

  test('other transports and the shared GET have no deadline', async () => {
    const p = createGet('http://x', (() => never<Response>()) as unknown as typeof fetch)('dataset', {})
    let settled = false
    p.then(() => { settled = true }, () => { settled = true })
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(settled).toBe(false)
  })
})
