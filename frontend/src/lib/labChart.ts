import type { LabBacktest, LabComparison, LabModel, LabPoint, LabSplit } from '../api/lab-types'
import { addDays } from './dates'

// Pure transforms from validated API objects to chart rows. Nothing here invents values: a missing band stays null (a gap)
// and no row is ever produced after the last observed week, so predictions cannot extend into the future.

export interface WindowWeek {
  /** Index in the window, left to right. */
  i: number
  week: string
  actual: number
  /** 0-based fold index and lead when this week is a forecast target of the split, otherwise null (observed context). */
  fold: number | null
  lead: number | null
  point: LabPoint | null
  /** Actual inside the 80% band; null without a band. Bounds are inclusive, as in the evaluator. */
  inside: boolean | null
}
export interface WindowFold { index: number; cutoff: string; first: number; last: number; calibrated: boolean; trainWeeks: number }
export interface ForecastWindow { weeks: WindowWeek[]; folds: WindowFold[]; max: number }

/**
 * Every fold of the split with `context` observed weeks before the first cutoff. Nothing is invented: a missing band stays
 * null and no week after the last observed one exists, so predictions never extend into the future. `max` covers every
 * actual, prediction and upper bound in the window, so a y-axis from 0 to `max` never clips an interval.
 */
export function forecastWindow(cmp: LabComparison, bt: LabBacktest, context = 8): ForecastWindow {
  const byWeek = new Map<string, { fold: number; p: LabPoint }>()
  bt.folds.forEach((f, fold) => f.points.forEach((p) => byWeek.set(p.week_start, { fold, p })))
  const start = addDays(bt.folds[0].cutoff, -7 * context), end = bt.folds.at(-1)!.points.at(-1)!.week_start
  const weeks = cmp.weekly_actuals.filter((w) => w.week_start >= start && w.week_start <= end).map((w, i): WindowWeek => {
    const hit = byWeek.get(w.week_start), iv = hit?.p.interval
    return { i, week: w.week_start, actual: w.orders_placed, fold: hit?.fold ?? null, lead: hit?.p.lead ?? null, point: hit?.p ?? null, inside: iv ? w.orders_placed >= iv.lower && w.orders_placed <= iv.upper : null }
  })
  const at = new Map(weeks.map((w) => [w.week, w.i]))
  const folds = bt.folds.map((f, index) => ({ index, cutoff: f.cutoff, first: at.get(f.points[0].week_start)!, last: at.get(f.points.at(-1)!.week_start)!, calibrated: f.points.some((p) => p.interval !== null), trainWeeks: f.train_weeks }))
  const max = Math.max(1, ...weeks.flatMap((w) => [w.actual, w.point?.predicted ?? 0, w.point?.interval?.upper ?? 0]))
  return { weeks, folds, max }
}

/** Rounds an axis maximum up to 1, 2, 2.5 or 5 times a power of ten, so the top tick is a readable number at or above `v`. */
export function niceMax(v: number): number {
  const p = 10 ** Math.floor(Math.log10(v)), m = v / p
  return p * ([1, 2, 2.5, 5, 10].find((s) => m <= s + 1e-9) ?? 10)
}

export const HEAT_STEPS = 6
/**
 * Fill and text of heat step 0 to 5: one hue, light to dark, darker means a larger value. The accent mix per step is the theme token
 * --heat-N (index.css), chosen so the 13px value clears 4.5:1 in both themes; only the strongest step flips to the inverse ink.
 */
export const heatStyle = (step: number) => ({
  background: `color-mix(in oklab, var(--accent) var(--heat-${step}), var(--panel))`,
  color: step >= HEAT_STEPS - 1 ? 'var(--accent-ink)' : 'var(--ink)',
})

export type HeatMetric = 'mae' | 'wape_pct' | 'coverage'
/**
 * Heat step 0 to 5 for a per-lead cell, scaled over every non-null value of that metric in the split, or null when the
 * metric is undefined (a null WAPE at zero volume, no bands yet). Null stays distinct from a measured 0.
 */
export function heatSteps(cmp: LabComparison, split: LabSplit, metric: HeatMetric): (m: LabModel, lead: number) => number | null {
  const all = cmp[split].models.flatMap((r) => r.by_lead.map((x) => x[metric])).filter((v): v is number => v !== null)
  const lo = Math.min(...all), hi = Math.max(...all)
  return (m, lead) => {
    const v = cmp[split].models.find((r) => r.model === m)!.by_lead[lead - 1][metric]
    return v === null ? null : hi === lo ? 0 : Math.round((5 * (v - lo)) / (hi - lo))
  }
}

export interface LeadRow { lead: number; model: number; naive: number; modelRmse: number; naiveRmse: number; skill: number | null; coverage: number | null; intervals: number }

/** Per-lead comparison of the selected model against naive, taken straight from the API's by_lead metrics. */
export function leadRows(cmp: LabComparison, split: LabSplit, model: LabModel): LeadRow[] {
  const get = (m: LabModel) => cmp[split].models.find((r) => r.model === m)!.by_lead
  const a = get(model), n = get('naive')
  return a.map((x, i) => ({ lead: i + 1, model: x.mae, naive: n[i].mae, modelRmse: x.rmse, naiveRmse: n[i].rmse, skill: x.skill, coverage: x.coverage, intervals: x.interval_n }))
}

export interface CoverageStats {
  weeks: number; zeroWeeks: number; thinWeeks: number; firstWeek: string; lastWeek: string
  leadingOrders: number; trailingOrders: number
  tailOrders: number; priorOrders: number; tailChangePct: number | null
  validationMean: number; tailMean: number
}

/** Diagnostics recomputed from the weekly series, not copied from a label. `thinWeeks` = weeks with orders but fewer than seven active days. */
export function coverageStats(cmp: LabComparison): CoverageStats {
  const w = cmp.weekly_actuals, n = w.length
  const sum = (a: number, b: number) => w.slice(a, b).reduce((s, x) => s + x.orders_placed, 0)
  const tail = sum(n - 8, n), prior = sum(n - 16, n - 8)
  const val = w.filter((x) => x.phase === 'validation')
  return {
    weeks: n, zeroWeeks: w.filter((x) => x.orders_placed === 0).length, thinWeeks: w.filter((x) => x.orders_placed > 0 && x.active_days < 7).length,
    firstWeek: w[0].week_start, lastWeek: w[n - 1].week_start, leadingOrders: cmp.diagnostics.leading_orders, trailingOrders: cmp.diagnostics.trailing_orders,
    tailOrders: tail, priorOrders: prior, tailChangePct: prior === 0 ? null : 100 * (tail / prior - 1),
    validationMean: val.reduce((s, x) => s + x.orders_placed, 0) / Math.max(1, val.length), tailMean: tail / 8,
  }
}

export interface RuntimeRow { model: LabModel; tuning: number; fit: number; inference: number; total: number }
export const runtimeRows = (cmp: LabComparison, split: LabSplit): RuntimeRow[] =>
  cmp[split].models.map((m) => ({ model: m.model, tuning: m.timing_totals_ms.tuning_ms, fit: m.timing_totals_ms.fit_ms, inference: m.timing_totals_ms.inference_ms, total: m.timing_totals_ms.tuning_ms + m.timing_totals_ms.fit_ms + m.timing_totals_ms.inference_ms }))

export interface SensitivityRow { omitted: string; winner: LabModel; changed: boolean; mae: Record<LabModel, number> }
/** `changed` = the leave-one-out winner differs from the primary validation winner. Informational only; selection is never changed by it. */
export const sensitivityRows = (cmp: LabComparison): SensitivityRow[] =>
  cmp.sensitivity_only.map((s) => ({ omitted: s.omitted, winner: s.winner, changed: s.winner !== cmp.identity.selected, mae: s.mae }))

