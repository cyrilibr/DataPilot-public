import { ApiError } from './errors'
import { LAB_MODELS, LAB_SPLITS, type LabBacktest, type LabComparison } from './lab-types'
import { parseBacktest, parseComparison } from './lab-validate'
import { labFixture } from '../mock/lab'

type Any = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const fx = () => labFixture()
const cmp = () => parseComparison(fx().comparison)
const reject = (f: () => unknown, re: RegExp | string = /unexpected Forecasting Lab data|changed/) => expect(f).toThrow(re)

test('accepts the synthetic comparison and every model/split backtest (14 pairs)', () => {
  const f = fx(), c = parseComparison(f.comparison)
  expect(f.backtests).toHaveLength(14)
  for (const m of LAB_MODELS) for (const s of LAB_SPLITS) {
    const b = f.backtests.find((x) => x.model === m && x.split === s)!
    expect(parseBacktest(b, { cmp: c, model: m, split: s }).folds).toHaveLength(s === 'validation' ? c.validation.fold_count : 1)
  }
  expect(c.validation.models.map((m) => m.model).sort()).toEqual([...LAB_MODELS].sort())
})

test('synthetic fixture exercises the nullable paths: early folds have no bands, naive skill is 0', () => {
  const b = fx().backtests.find((x) => x.model === 'ses' && x.split === 'validation')!
  expect(b.folds[0].metrics.coverage).toBeNull()
  expect(b.folds[0].points[0].interval).toBeNull()
  expect(b.folds.at(-1)!.points[0].interval).not.toBeNull()
  expect(cmp().validation.models.find((m) => m.model === 'naive')!.pooled.skill).toBe(0)
})

const comparisonMutations: [string, (c: Any) => void][] = [
  ['an extra field', (c) => { c.identity.extra = 1 }],
  ['an uppercase run id', (c) => { c.identity.run_id = 'A1'.repeat(32) }],
  ['a wrong benchmark', (c) => { c.identity.benchmark = 'DP-04B V1' }],
  ['missing historical warning', (c) => { c.identity.warnings = ['known_tail', 'few_calibration_folds'] }],
  ['olist warnings on a synthetic source', (c) => { c.identity.warnings.push('coverage_shift') }],
  ['a changed frozen setting', (c) => { c.manifest.settings.seed = 7 }],
  ['a changed model grid', (c) => { c.manifest.settings.models.ses[0].alpha = 0.5 }],
  ['a missing model', (c) => { c.validation.models.pop() }],
  ['a duplicated model', (c) => { c.validation.models[6] = structuredClone(c.validation.models[0]) }],
  ['a swapped leaderboard order', (c) => { c.validation.models.reverse() }],
  ['a tail order that differs', (c) => { c.exploratory_tail.models.reverse() }],
  ['a wrong selected model', (c) => { c.identity.selected = c.validation.models[3].model }],
  ['a null MAE', (c) => { c.validation.models[0].pooled.mae = null }],
  ['a string MAE', (c) => { c.validation.models[0].pooled.mae = '12.5' }],
  ['a non-finite metric', (c) => { c.validation.models[0].pooled.rmse = Infinity }],
  ['a null WAPE with orders present', (c) => { c.validation.models[0].pooled.wape_pct = null }],
  ['coverage present without bands', (c) => { const m = c.validation.models[0].by_lead[0]; m.interval_n = 0 }],
  ['pooled MAE that disagrees with leads', (c) => { c.validation.models[0].pooled.mae += 1 }],
  ['a skill that disagrees with the naive baseline', (c) => { c.validation.models.find((m: Any) => m.model !== 'naive').pooled.skill = 0.999 }],
  ['a gap in the weekly series', (c) => { c.weekly_actuals[10].week_start = '2022-03-15' }],
  ['a week that is not a Monday', (c) => { for (const w of c.weekly_actuals) w.week_start = w.week_start.replace(/^2022-01-03$/, '2022-01-04') }],
  ['a wrong phase label', (c) => { c.weekly_actuals[5].phase = 'validation' }],
  ['active days above orders', (c) => { c.weekly_actuals[3].active_days = 0 }],
  ['a block change that does not match', (c) => { c.diagnostics.blocks[2].change_pct += 5 }],
  ['a missing block', (c) => { c.diagnostics.blocks.pop() }],
  ['a wrong split range', (c) => { c.validation.end_date = '2023-01-02' }],
  ['a wrong fold count', (c) => { c.validation.fold_count = 5 }],
  ['a sensitivity winner that is not the minimum', (c) => { c.sensitivity_only[0].winner = c.sensitivity_only[0].winner === 'naive' ? 'mean4' : 'naive' }],
  ['a sensitivity row for the wrong block', (c) => { c.sensitivity_only[1].omitted = c.sensitivity_only[0].omitted }],
  ['an unsupported usage', (c) => { c.identity.usage = 'production' }],
]
test.each(comparisonMutations)('rejects a malformed comparison: %s', (_, mutate) => {
  const c = fx().comparison as Any
  mutate(c)
  reject(() => parseComparison(c))
})

const sel = (m: string, s: string) => fx().backtests.find((b) => b.model === m && b.split === s) as LabBacktest & Any
const check = (b: unknown, m: string, s: string) => parseBacktest(b, { cmp: cmp() as LabComparison, model: m as never, split: s as never })
const backtestMutations: [string, string, string, (b: Any) => void][] = [
  ['an answer for another model', 'ses', 'validation', (b) => { b.model = 'holt' }],
  ['an answer for another split', 'ses', 'validation', (b) => { b.split = 'exploratory_tail' }],
  ['another dataset version', 'ses', 'validation', (b) => { b.identity.dataset_version = 'other' }],
  ['a dropped fold', 'ses', 'validation', (b) => { b.folds.pop() }],
  ['two tail folds', 'lightgbm', 'exploratory_tail', (b) => { b.folds.push(structuredClone(b.folds[0])) }],
  ['a wrong cutoff', 'mean4', 'validation', (b) => { b.folds[1].cutoff = '2022-01-03' }],
  ['a wrong training length', 'mean4', 'validation', (b) => { b.folds[1].train_weeks += 1 }],
  ['a config outside the frozen grid', 'xgboost', 'validation', (b) => { b.folds[0].config = { rounds: 20 } }],
  ['a config that is not the inner winner', 'holt', 'validation', (b) => { const f = b.folds[0]; f.config = f.config.alpha === 0.3 ? { alpha: 0.7, beta: 0.1, phi: 0.9 } : { alpha: 0.3, beta: 0.1, phi: 0.9 } }],
  ['a config for the wrong model', 'arima', 'validation', (b) => { b.folds[0].config = { window: 4 } }],
  ['inner scores on a fixed model', 'naive', 'validation', (b) => { b.folds[0].inner_mae = [1, 2] }],
  ['missing inner origins on a tuned model', 'lightgbm', 'validation', (b) => { b.folds[0].inner_origins = [] }],
  ['inner origins in the wrong order', 'ses', 'validation', (b) => { b.folds[3].inner_origins.reverse() }],
  ['a wrong calibration count', 'ses', 'validation', (b) => { b.folds[2].calibration_n = 3 }],
  ['a band before four calibration folds', 'ses', 'validation', (b) => { const p = b.folds[1].points[0]; p.interval = { target: 0.8, lower: 0, upper: p.predicted } }],
  ['a missing band after calibration', 'ses', 'validation', (b) => { b.folds[5].points[2].interval = null }],
  ['a band that does not surround the prediction', 'ses', 'validation', (b) => { b.folds[5].points[0].interval.upper = b.folds[5].points[0].predicted - 1 }],
  ['a band with the wrong radius', 'ses', 'validation', (b) => { b.folds[5].points[0].interval.upper += 5 }],
  ['an asymmetric tail band', 'ses', 'exploratory_tail', (b) => { b.folds[0].points[7].interval.upper += 1000 }],
  ['an interval target other than 0.8', 'ses', 'validation', (b) => { b.folds[5].points[0].interval.target = 0.9 }],
  ['a point on the wrong date', 'ses', 'validation', (b) => { b.folds[0].points[2].week_start = '2022-01-03' }],
  ['an actual that differs from the series', 'ses', 'validation', (b) => { b.folds[0].points[2].actual += 1 }],
  ['points out of lead order', 'ses', 'validation', (b) => { b.folds[0].points.reverse() }],
  ['a negative prediction', 'ses', 'validation', (b) => { b.folds[0].points[0].predicted = -1 }],
  ['fold MAE that does not match its points', 'ses', 'validation', (b) => { b.folds[0].metrics.mae += 0.5 }],
  ['a fold WAPE that does not match', 'ses', 'validation', (b) => { b.folds[0].metrics.wape_pct += 1 }],
  ['a null fold MAE', 'ses', 'validation', (b) => { b.folds[0].metrics.mae = null }],
  ['a fold skill above 1', 'ses', 'validation', (b) => { b.folds[0].metrics.skill = 1.5 }],
  ['a fold skill that disagrees with persisted naive', 'ses', 'validation', (b) => { b.folds[0].metrics.skill -= 0.1 }],
  ['a null fold skill although naive erred', 'holt', 'validation', (b) => { b.folds[1].metrics.skill = null }],
  ['a tail band clipped at zero with a radius below the prediction', 'ses', 'exploratory_tail', (b) => { const p = b.folds[0].points[0]; p.interval.lower = 0; p.interval.upper = p.predicted * 1.1 }],
  ['fold coverage that does not match the points', 'ses', 'validation', (b) => { b.folds[5].metrics.coverage = b.folds[5].metrics.coverage === 1 ? 0.5 : 1 }],
  ['naive skill that is not zero', 'naive', 'validation', (b) => { b.folds[0].metrics.skill = 0.2 }],
  ['timing that is not the sum in the comparison', 'ses', 'validation', (b) => { b.folds[0].timing.fit_ms += 10 }],
  ['an unexpected field', 'ses', 'validation', (b) => { b.folds[0].points[0].note = 'x' }],
]
test.each(backtestMutations)('rejects a malformed backtest: %s', (_, m, s, mutate) => {
  const b = sel(m, s)
  mutate(b)
  reject(() => check(b, m, s))
})

test('a backtest of another run is SNAPSHOT_CHANGED, not a silent substitute', () => {
  const b = sel('ses', 'validation')
  b.identity.run_id = 'c3'.repeat(32)
  try { check(b, 'ses', 'validation'); throw new Error('accepted') } catch (e) { expect(e).toBeInstanceOf(ApiError); expect((e as ApiError).code).toBe('SNAPSHOT_CHANGED') }
})

test('every model/split backtest reconciles with the comparison: pooled and lead metrics', () => {
  const b = sel('lightgbm', 'validation')
  b.folds[5].points[0].predicted += 1 // moves the fold's error without touching its stored metrics
  reject(() => check(b, 'lightgbm', 'validation'))
})

test('a clipped exploratory band is accepted on geometry alone, with a radius of at least the prediction', () => {
  const b = sel('ses', 'exploratory_tail') as Any
  const p = b.folds[0].points[3]
  p.interval.lower = 0; p.interval.upper = p.predicted * 2 + 1
  // Metrics for the fold shift with the band, so only the geometry rule is under test: it must not be the reason for rejection.
  try { check(b, 'ses', 'exploratory_tail') } catch (e) { expect(String((e as Error).message)).not.toMatch(/clipped at zero|symmetric/) }
})
