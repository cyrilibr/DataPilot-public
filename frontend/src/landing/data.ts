// Everything the landing draws comes from the same synthetic fixtures the app uses (src/mock). Its question field is a fixture-only
// demo: it answers the scripted examples below, matched exactly, and nothing else. No SQL, guard or row count is shown, because none runs.
import { addDays, longDate } from '../lib/dates'
import { formatBRLCompact, formatBRLWhole, formatInt } from '../lib/format'
import { normalize } from '../mock/copilot'
import { buckets, categories, COVERAGE, DATASET_VERSION, summaryMetrics } from '../mock/data'
import { labFixture } from '../mock/lab'

export const MODEL: Record<string, string> = { naive: 'Naive', mean4: '4-week mean', ses: 'Simple exponential smoothing', holt: 'Holt', arima: 'ARIMA', xgboost: 'XGBoost', lightgbm: 'LightGBM' }

export const END = COVERAGE.end_date
export const START_90 = addDays(END, -90)
export const VERSION = DATASET_VERSION

const weekly = (start: string) => buckets(start, END, 'week').filter((_, i, a) => i > 0 && i < a.length - 1)
const n = (v: string | null) => (v === null ? 0 : Number(v))

let memo: ReturnType<typeof build> | undefined
function build() {
  const all = weekly(COVERAGE.start_date).filter((b) => b.metrics.orders_placed > 0)
  const days = buckets(addDays(END, -210), END, 'day')
  const lab = labFixture()
  const sel = lab.comparison.identity.selected
  const tail = lab.backtests.find((b) => b.model === sel && b.split === 'exploratory_tail')!.folds[0]
  const val = lab.comparison.validation.models.find((m) => m.model === sel)!.pooled
  const tailPooled = lab.comparison.exploratory_tail.models.find((m) => m.model === sel)!.pooled
  const actuals = lab.comparison.weekly_actuals.map((w) => w.orders_placed)
  return {
    gmvWeekly: all.map((b) => n(b.metrics.gmv_brl)),
    ordersWeekly: all.map((b) => b.metrics.orders_placed),
    onTimeWeekly: all.map((b) => n(b.metrics.on_time_rate_pct)),
    reviewWeekly: all.map((b) => n(b.metrics.avg_review_score)),
    deliveryWeekly: all.map((b) => n(b.metrics.avg_delivery_hours)),
    gmvDaily: days.map((b) => n(b.metrics.gmv_brl)),
    /** Weekly orders of the Forecasting Lab fixture, the exploratory-tail backtest of the selected model (known weeks, not a forecast) and its pooled validation scores. */
    forecast: {
      actuals, cut: actuals.length - tail.points.length, model: sel, identity: lab.comparison.identity, n: tail.points.length,
      // Observed coverage of the nominal 80% interval on the tail weeks, from the fixture's own pooled metrics (a point may lack an interval, so the denominator is interval_n).
      inBand: Math.round((tailPooled.coverage ?? 0) * tailPooled.interval_n), bandOf: tailPooled.interval_n,
      predicted: tail.points.map((p) => p.predicted),
      lower: tail.points.map((p) => p.interval?.lower ?? p.predicted),
      upper: tail.points.map((p) => p.interval?.upper ?? p.predicted),
      tailActual: tail.points.map((p) => p.actual),
      weeks: lab.comparison.weekly_actuals.map((w) => w.week_start),
      mae: val.mae, folds: lab.comparison.validation.fold_count,
    },
  }
}
export const series = () => (memo ??= build())

/** Smooth a series with a centred moving average, then scale it to 0..1. */
export function shape(values: number[], win = 1) {
  const sm = values.map((_, i) => { const a = values.slice(Math.max(0, i - win), i + win + 1); return a.reduce((s, x) => s + x, 0) / a.length })
  const lo = Math.min(...sm), hi = Math.max(...sm)
  return sm.map((v) => (hi === lo ? 0.5 : (v - lo) / (hi - lo)))
}

/** Catmull-Rom through the points, as cubic Bézier segments. */
export function curve(pts: [number, number][]) {
  if (pts.length < 2) return ''
  let d = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] ?? pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] ?? p2
    const t = 0.18
    d += ` C${(p1[0] + (p2[0] - p0[0]) * t).toFixed(1)},${(p1[1] + (p2[1] - p0[1]) * t).toFixed(1)} ${(p2[0] - (p3[0] - p1[0]) * t).toFixed(1)},${(p2[1] - (p3[1] - p1[1]) * t).toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`
  }
  return d
}

// ---------- The question field: scripted examples, matched exactly, answered from the fixtures ----------

type Base = { question: string; title: string; sentence: string }
export type Answer =
  | (Base & { kind: 'series'; figure: string; delta?: string; points: number[]; labels: string[]; evidence: string[]; color?: 'accent' | 'terra' })
  | (Base & { kind: 'rank'; figure: string; items: { label: string; value: number; text: string }[]; evidence: string[] })
  | (Base & { kind: 'backtest'; figure: string; evidence: string[] })
  | (Base & { kind: 'unscripted' })

/** The only questions the demo answers. The third is a historical backtest of known weeks, never a prediction. */
export const SUGGESTED = ['How did sales move this quarter?', 'Top categories by GMV', 'How did the backtest do on past weeks?'] as const

const pct = (a: number, b: number) => `${a >= b ? '+' : ''}${(((a - b) / b) * 100).toFixed(1)}%`
const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length
const interval = `${START_90} to ${END}, end excluded`
const fixture = ['Synthetic fixture', VERSION]

function sales(question: string): Answer {
  const prevFrom = addDays(END, -180)
  const weeks = weekly(START_90)
  const now = summaryMetrics(START_90, END), before = summaryMetrics(prevFrom, START_90)
  return {
    kind: 'series', question, title: 'Delivered merchandise GMV, weekly', figure: formatBRLWhole(now.gmv_brl), delta: pct(n(now.gmv_brl), n(before.gmv_brl)),
    sentence: `Delivered GMV reached ${formatBRLWhole(now.gmv_brl)} from ${longDate(START_90)} to ${longDate(addDays(END, -1))}, ${pct(n(now.gmv_brl), n(before.gmv_brl))} on the 90 days before.`,
    points: weeks.map((w) => n(w.metrics.gmv_brl)), labels: weeks.map((w) => w.start_date), evidence: [...fixture, interval, `${weeks.length} weekly points`],
  }
}

function topCategories(question: string): Answer {
  const top = categories(START_90, END).slice(0, 5)
  return {
    kind: 'rank', question, title: 'Top categories by delivered GMV', figure: formatBRLWhole(top[0].gmv_brl),
    sentence: `${top[0].category_label} leads with ${formatBRLWhole(top[0].gmv_brl)} from ${longDate(START_90)} to ${longDate(addDays(END, -1))}, ahead of ${top[1].category_label.toLowerCase()}.`,
    items: top.map((c) => ({ label: c.category_label, value: Number(c.gmv_brl), text: formatBRLCompact(Number(c.gmv_brl)) })), evidence: [...fixture, interval, `top ${top.length} categories`],
  }
}

function backtest(question: string): Answer {
  const f = series().forecast, id = f.identity
  return {
    kind: 'backtest', question, title: 'Historical backtest: weeks inside the nominal 80% interval', figure: `${f.inBand} of ${f.bandOf} weeks`,
    sentence: `On the last ${f.n} known weeks of a separate synthetic series, a stand-in ${MODEL[f.model] ?? f.model} forecaster predicted about ${formatInt(Math.round(mean(f.predicted)))} orders a week against ${formatInt(Math.round(mean(f.tailActual)))} actual. The interval is nominally 80%; ${f.inBand} of ${f.bandOf} actual weeks fell inside it, too few to judge calibration. This is a historical backtest, not a forecast.`,
    evidence: ['Synthetic fixture', `Forecasting Lab ${id.dataset_version}`, `stand-in forecaster shaped like ${id.benchmark}`, 'exploratory tail'],
  }
}

const SCRIPT = [sales, topCategories, backtest]

/** Exact match on the scripted questions, with the Copilot fixture's normalisation. Anything else gets no figure, no chart and no SQL. */
export function answer(raw: string): Answer {
  const question = raw.trim()
  const i = SUGGESTED.findIndex((s) => normalize(s) === normalize(question))
  if (i >= 0) return SCRIPT[i](question)
  return { kind: 'unscripted', question, title: 'Not a scripted example', sentence: 'This demo runs on fixtures and answers only its scripted examples. Nothing you type is sent anywhere. Choose one of the example questions.' }
}
