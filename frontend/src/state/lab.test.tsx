import { act, renderHook, waitFor } from '@testing-library/react'
import { ApiError } from '../api/errors'
import { LAB_MODELS, LAB_SPLITS, type LabTransport } from '../api/lab-types'
import { validatedLab } from '../api/lab-validate'
import { labFixture, MOCK_RUN_ID } from '../mock/lab'
import { MAX_SNAPSHOT_RETRIES } from './useDashboard'
import { loadBacktest, parseScope, scopeQuery, useLab } from './useLab'

type Fx = ReturnType<typeof labFixture>
const deferred = <T,>() => { let resolve!: (v: T) => void; const promise = new Promise<T>((r) => { resolve = r }); return { promise, resolve } }
const unavailable = () => new ApiError(503, 'DATA_UNAVAILABLE', 'down', 'r-503')
/** A different published run: same data, new run id on the comparison and every backtest. */
const republished = (id: string): Fx => { const f = labFixture(); f.comparison.identity.run_id = id; f.backtests.forEach((b) => { b.identity.run_id = id }); return f }
const transport = (fx: () => Fx, over: Partial<LabTransport> = {}): LabTransport => ({
  getComparison: async () => fx().comparison,
  getBacktest: async (rid, m, s) => {
    const f = fx()
    if (rid !== f.comparison.identity.run_id) throw unavailable()
    return f.backtests.find((b) => b.model === m && b.split === s)
  },
  ...over,
})
const hook = (t: LabTransport) => renderHook(() => useLab(validatedLab(t)))
const loaded = (r: ReturnType<typeof hook>) => waitFor(() => expect(r.result.current.backtest.data).toBeDefined())

test('loads the real identity, defaults to the validation winner and the validation split', async () => {
  const r = hook(transport(labFixture))
  expect(r.result.current.comparison.loading).toBe(true)
  await loaded(r)
  const { comparison, model, split, backtest } = r.result.current
  expect(split).toBe('validation')
  expect(model).toBe(comparison.data!.identity.selected)
  expect(backtest.data!.identity).toEqual(comparison.data!.identity)
})

test('all seven models on both splits load the matching backtest and never another', async () => {
  const r = hook(transport(labFixture))
  await loaded(r)
  for (const s of LAB_SPLITS) for (const m of LAB_MODELS) {
    act(() => { r.result.current.setSplit(s); r.result.current.setModel(m) })
    expect(r.result.current.backtest.data).toBeUndefined() // nothing from the previous selection is offered
    await waitFor(() => expect(r.result.current.backtest.data).toBeDefined())
    expect(r.result.current.backtest.data).toMatchObject({ model: m, split: s })
  }
})

test('out-of-order responses never replace the newest selection and the old request is aborted', async () => {
  const slow = deferred<void>(), signals: AbortSignal[] = []
  const t = transport(labFixture, {
    getBacktest: async (_r, m, s, sig) => {
      signals.push(sig!)
      if (m === 'mean4') await slow.promise
      return labFixture().backtests.find((b) => b.model === m && b.split === s)
    },
  })
  const r = hook(t)
  await loaded(r)
  act(() => r.result.current.setModel('mean4'))
  await waitFor(() => expect(signals.length).toBe(2))
  act(() => r.result.current.setModel('holt'))
  await waitFor(() => expect(r.result.current.backtest.data?.model).toBe('holt'))
  expect(signals[1].aborted).toBe(true)
  await act(async () => { slow.resolve(); await Promise.resolve() })
  expect(r.result.current.backtest.data?.model).toBe('holt')
})

test('a stale run id discards the panel, re-reads the comparison and loads under the new run', async () => {
  let live = labFixture()
  const t = transport(() => live)
  const r = hook(t)
  await loaded(r)
  const old = r.result.current.comparison.data!.identity.run_id
  live = republished('d4'.repeat(32))
  act(() => r.result.current.setModel('mean4')) // asks for the old run; server answers 503
  await waitFor(() => expect(r.result.current.comparison.data?.identity.run_id).toBe('d4'.repeat(32)))
  await waitFor(() => expect(r.result.current.backtest.data).toBeDefined())
  expect(r.result.current.backtest.data!.identity.run_id).toBe('d4'.repeat(32))
  expect(r.result.current.backtest.data!.identity.run_id).not.toBe(old)
  expect(r.result.current.backtest.data!.model).toBe('mean4')
})

test('a backtest that claims another run is rejected rather than shown', async () => {
  const t = transport(labFixture, { getBacktest: async (_r, m, s) => republished('e5'.repeat(32)).backtests.find((b) => b.model === m && b.split === s) })
  const r = hook(t)
  await waitFor(() => expect(r.result.current.backtest.error?.code).toBe('SNAPSHOT_CHANGED'))
  expect(r.result.current.backtest.data).toBeUndefined()
})

test('recovery is bounded when the run keeps changing', async () => {
  let n = 0
  const fx = () => republished(String(n++ % 10).repeat(64))
  let comparisons = 0
  const t = transport(labFixture, {
    getComparison: async () => { comparisons++; return fx().comparison },
    getBacktest: async () => { throw unavailable() },
  })
  const r = hook(t)
  // The comparison id differs on every read, so each 503 is a run change until the budget is spent.
  await waitFor(() => expect(r.result.current.backtest.error?.code).toBe('SNAPSHOT_CHANGED'))
  expect(comparisons).toBeLessThanOrEqual(2 + 2 * (MAX_SNAPSHOT_RETRIES + 1))
  await new Promise((res) => setTimeout(res, 30))
  const settled = comparisons
  await new Promise((res) => setTimeout(res, 30))
  expect(comparisons).toBe(settled)
})

test('a 503 for the same run is an outage, keeps the error and is retryable', async () => {
  let down = true
  const t = transport(labFixture, { getBacktest: async (_r, m, s) => { if (down) throw unavailable(); return labFixture().backtests.find((b) => b.model === m && b.split === s) } })
  const r = hook(t)
  await waitFor(() => expect(r.result.current.backtest.error?.code).toBe('DATA_UNAVAILABLE'))
  expect(r.result.current.backtest.data).toBeUndefined()
  down = false
  act(() => r.result.current.retry())
  await loaded(r)
})

test('loadBacktest keeps the original 503 if the comparison cannot be re-read', async () => {
  const api = validatedLab(transport(labFixture, { getBacktest: async () => { throw unavailable() }, getComparison: async () => { throw new ApiError(0, 'NETWORK_ERROR', 'net') } }))
  const cmp = labFixture().comparison
  await expect(loadBacktest(api, validatedCmp(cmp), 'ses', 'validation', new AbortController().signal)).rejects.toMatchObject({ code: 'DATA_UNAVAILABLE', requestId: 'r-503' })
})
const validatedCmp = (c: Fx['comparison']) => c as never

test('unavailable comparison and unavailable artifact are surfaced, never replaced by data', async () => {
  const r = hook(transport(labFixture, { getComparison: async () => { throw unavailable() } }))
  await waitFor(() => expect(r.result.current.comparison.error?.code).toBe('DATA_UNAVAILABLE'))
  expect(r.result.current.comparison.data).toBeUndefined()
  expect(r.result.current.backtest.data).toBeUndefined()
})

test('a malformed comparison becomes BAD_RESPONSE and no panel loads', async () => {
  const r = hook(transport(() => { const f = labFixture(); (f.comparison as never as { validation: { models: unknown[] } }).validation.models.pop(); return f }))
  await waitFor(() => expect(r.result.current.comparison.error?.code).toBe('BAD_RESPONSE'))
  expect(r.result.current.backtest.data).toBeUndefined()
})

test('selection survives a republish and the new run is shown only under the same model and split', async () => {
  let live = labFixture()
  const r = hook(transport(() => live))
  await loaded(r)
  act(() => { r.result.current.setModel('arima'); r.result.current.setSplit('exploratory_tail') })
  await waitFor(() => expect(r.result.current.backtest.data).toMatchObject({ model: 'arima', split: 'exploratory_tail' }))
  live = republished('f6'.repeat(32))
  act(() => r.result.current.retry())
  await waitFor(() => expect(r.result.current.backtest.data?.identity.run_id).toBe('f6'.repeat(32)))
  expect(r.result.current.backtest.data).toMatchObject({ model: 'arima', split: 'exploratory_tail' })
})

test('the URL scope accepts only known values and writes back only non-defaults', () => {
  expect(parseScope('#forecasting')).toEqual({ split: 'validation', model: undefined, fold: null, lead: null, metric: 'mae' })
  expect(parseScope('#forecasting?split=exploratory_tail&model=xgboost&fold=3&lead=8&metric=coverage'))
    .toEqual({ split: 'exploratory_tail', model: 'xgboost', fold: 2, lead: 8, metric: 'coverage' })
  // Unknown, repeated, out-of-range or malformed values fall back to the default, one key at a time.
  expect(parseScope('#forecasting?split=test&model=LightGBM&fold=0&lead=9&metric=rmse')).toEqual(parseScope('#forecasting'))
  expect(parseScope('#forecasting?model=ses&model=holt&fold=1.5&lead=-1&fold=2')).toEqual(parseScope('#forecasting'))
  expect(parseScope('#forecasting?lead=%33').lead).toBe(3)
  expect(scopeQuery(parseScope('#forecasting'))).toBe('')
  expect(scopeQuery({ split: 'exploratory_tail', model: 'ses', fold: 0, lead: 2, metric: 'wape_pct' })).toBe('split=exploratory_tail&model=ses&fold=1&lead=2&metric=wape_pct')
})

test('a split change drops the fold and keeps the lead; a model change keeps both', async () => {
  window.location.hash = '#forecasting'
  const r = hook(transport(labFixture))
  await loaded(r)
  act(() => { r.result.current.setFold(3); r.result.current.setLead(2) })
  act(() => r.result.current.setModel('ses'))
  expect([r.result.current.fold, r.result.current.lead]).toEqual([3, 2])
  act(() => r.result.current.setSplit('exploratory_tail'))
  expect([r.result.current.fold, r.result.current.lead]).toEqual([null, 2])
  act(() => r.result.current.selectWeek(0, 5))
  expect([r.result.current.fold, r.result.current.lead]).toEqual([0, 5])
  await waitFor(() => expect(window.location.hash).toBe('#forecasting?split=exploratory_tail&model=ses&fold=1&lead=5'))
  window.location.hash = ''
})

test('a republished run is recorded as the previous run, so the page can say it changed', async () => {
  let live = labFixture()
  const r = hook(transport(() => live))
  await loaded(r)
  expect(r.result.current.previousRun).toBeUndefined()
  live = republished('e5'.repeat(32))
  act(() => r.result.current.setModel('holt'))
  await waitFor(() => expect(r.result.current.comparison.data?.identity.run_id).toBe('e5'.repeat(32)))
  expect(r.result.current.previousRun).toBe(MOCK_RUN_ID)
})
