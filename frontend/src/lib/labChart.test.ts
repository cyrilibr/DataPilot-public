import type { LabComparison } from '../api/lab-types'
import { labFixture } from '../mock/lab'
import { coverageStats, forecastWindow, heatSteps, leadRows, niceMax, runtimeRows, sensitivityRows } from './labChart'

const fx = () => labFixture()
const bt = (f: ReturnType<typeof fx>, model: string, split: string) => f.backtests.find((b) => b.model === model && b.split === split)!

test('the forecast window is chronological, predicted only on target weeks, and never past the last observed week', () => {
  const f = fx()
  const v = forecastWindow(f.comparison, bt(f, 'ses', 'validation'))
  expect(v.weeks.map((r) => r.week)).toEqual([...v.weeks.map((r) => r.week)].sort())
  expect(v.weeks.filter((r) => r.point)).toHaveLength(6 * 8)
  expect(v.weeks.filter((r) => !r.point)).toHaveLength(8) // eight observed context weeks before the first cutoff
  const lastObserved = f.comparison.weekly_actuals.at(-1)!.week_start
  const tail = forecastWindow(f.comparison, bt(f, 'ses', 'exploratory_tail'), 16)
  expect(tail.weeks.at(-1)!.week).toBe(lastObserved) // the final target week is an observed week
  expect(tail.folds).toHaveLength(1)
  for (const r of v.weeks.filter((x) => !x.point)) expect([r.fold, r.lead, r.inside]).toEqual([null, null, null])
  v.folds.forEach((fo, k) => { expect(v.weeks[fo.first].week).toBe(bt(f, 'ses', 'validation').folds[k].cutoff); expect(fo.last - fo.first).toBe(7) })
})

test('missing bands stay null, calibration follows the protocol and inside is inclusive', () => {
  const f = fx()
  const v = forecastWindow(f.comparison, bt(f, 'holt', 'validation'))
  expect(v.folds.map((x) => x.calibrated)).toEqual([false, false, false, false, true, true])
  for (const r of v.weeks.filter((x) => x.fold !== null && x.fold < 4)) expect(r.inside).toBeNull()
  for (const r of v.weeks.filter((x) => x.fold !== null && x.fold >= 4)) {
    const iv = r.point!.interval!
    expect(r.inside).toBe(r.actual >= iv.lower && r.actual <= iv.upper)
  }
})

test('the y-axis maximum covers every actual, prediction and upper bound, so no interval is clipped', () => {
  const f = fx()
  for (const s of ['validation', 'exploratory_tail'] as const) for (const b of f.backtests.filter((x) => x.split === s)) {
    const v = forecastWindow(f.comparison, b)
    const top = niceMax(v.max)
    for (const fo of b.folds) for (const p of fo.points) {
      expect(p.predicted).toBeLessThanOrEqual(v.max)
      if (p.interval) expect(p.interval.upper).toBeLessThanOrEqual(top)
    }
  }
  // A tail whose predictions sit far above actuals near zero, as in the live Olist run.
  const b = structuredClone(bt(f, 'lightgbm', 'exploratory_tail'))
  b.folds[0].points.forEach((p, i) => { p.actual = i; p.interval = { target: 0.8, lower: 0, upper: 4000 + i } })
  expect(forecastWindow(f.comparison, b).max).toBe(4007)
  expect([niceMax(4007), niceMax(1), niceMax(201), niceMax(250)]).toEqual([5000, 1, 250, 250])
})

test('heat steps scale per split and metric, and an undefined value stays null rather than 0', () => {
  const f = fx()
  const step = heatSteps(f.comparison, 'validation', 'mae')
  const all = f.comparison.validation.models.flatMap((m) => m.by_lead.map((_, j) => step(m.model, j + 1)))
  expect(Math.min(...(all as number[]))).toBe(0)
  expect(Math.max(...(all as number[]))).toBe(5)
  const c = structuredClone(f.comparison)
  c.exploratory_tail.models[0].by_lead[2].wape_pct = null
  expect(heatSteps(c, 'exploratory_tail', 'wape_pct')(c.exploratory_tail.models[0].model, 3)).toBeNull()
  c.validation.models.forEach((m) => m.by_lead.forEach((x) => { x.coverage = 0 }))
  expect(heatSteps(c, 'validation', 'coverage')('naive', 1)).toBe(0) // a measured 0% is a value, not a gap
})

test('lead rows carry the API metrics unchanged and compare against naive', () => {
  const f = fx()
  const rows = leadRows(f.comparison, 'validation', 'holt')
  const holt = f.comparison.validation.models.find((m) => m.model === 'holt')!.by_lead
  const naive = f.comparison.validation.models.find((m) => m.model === 'naive')!.by_lead
  expect(rows).toHaveLength(8)
  rows.forEach((r, i) => expect([r.model, r.naive, r.skill, r.coverage]).toEqual([holt[i].mae, naive[i].mae, holt[i].skill, holt[i].coverage]))
  expect(leadRows(f.comparison, 'validation', 'naive').every((r) => r.model === r.naive)).toBe(true)
})

test('coverage diagnostics are recomputed from the series and agree with the API diagnostics', () => {
  const c = fx().comparison
  const s = coverageStats(c)
  expect(s.weeks).toBe(c.weekly_actuals.length)
  expect(s.zeroWeeks).toBe(c.diagnostics.zero_weeks)
  expect(s.tailOrders).toBe(c.diagnostics.blocks.at(-1)!.orders)
  expect(s.priorOrders).toBe(c.diagnostics.blocks.at(-2)!.orders)
  expect(s.tailChangePct).toBeCloseTo(c.diagnostics.blocks.at(-1)!.change_pct!, 9)
  expect(s.thinWeeks).toBe(0)
})

test('diagnostics count zero and thin weeks and report a tail collapse without a cause', () => {
  const c: LabComparison = fx().comparison
  const n = c.weekly_actuals.length
  c.weekly_actuals.slice(n - 8).forEach((w) => { w.orders_placed = 10; w.active_days = 3 })
  c.weekly_actuals[5].orders_placed = 0; c.weekly_actuals[5].active_days = 0
  const s = coverageStats(c)
  expect([s.zeroWeeks, s.thinWeeks, s.tailOrders]).toEqual([1, 8, 80])
  expect(s.tailChangePct!).toBeLessThan(-80)
  c.weekly_actuals.slice(n - 16, n - 8).forEach((w) => { w.orders_placed = 0; w.active_days = 0 })
  expect(coverageStats(c).tailChangePct).toBeNull() // no division by a zero prior block
})

test('runtime rows keep tuning, fitting and inference apart and sum to the total', () => {
  const c = fx().comparison
  for (const r of runtimeRows(c, 'validation')) {
    expect(r.total).toBeCloseTo(r.tuning + r.fit + r.inference, 9)
    if (['naive', 'mean4', 'arima'].includes(r.model)) expect(r.tuning).toBe(0)
    else expect(r.tuning).toBeGreaterThan(0)
  }
})

test('sensitivity flags winners that differ from the primary selection without changing it', () => {
  const c = fx().comparison
  const before = c.identity.selected
  const rows = sensitivityRows(c)
  expect(rows).toHaveLength(c.validation.fold_count)
  rows.forEach((r, i) => expect(r.changed).toBe(c.sensitivity_only[i].winner !== before))
  expect(c.identity.selected).toBe(before)
})

