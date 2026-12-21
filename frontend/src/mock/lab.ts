import { ApiError } from '../api/errors'
import { FROZEN_MODELS, FROZEN_SETTINGS, PROTOCOL_COMMIT } from '../api/lab-validate'
import { LAB_MODELS, type LabBacktest, type LabComparison, type LabFold, type LabMetrics, type LabModel, type LabModelResult, type LabSplit, type LabTransport } from '../api/lab-types'
import { addDays } from '../lib/dates'

// SYNTHETIC FIXTURE. A deterministic weekly series and simple stand-in forecasters shaped like the frozen DP-04B V2 contract.
// These are not trained models and say nothing about real performance. Nothing here reads Olist data.
export const MOCK_RUN_ID = 'a1'.repeat(32)
const N = 82 // interior weeks: K = floor((82 - 8 - 26) / 8) = 6 validation folds, so the last two folds carry intervals
const K = Math.floor((N - 8 - 26) / 8)
const FIRST_MONDAY = '2022-01-03'
const TUNED = ['ses', 'holt', 'xgboost', 'lightgbm']

const orders = Array.from({ length: N }, (_, i) => 420 + 3 * i + [0, 25, -15, 40, 10, -30, 20, 5][i % 8] + (i === 37 ? -120 : 0))

function forecast(m: LabModel, cfg: Record<string, unknown>, y: number[]): number[] {
  const last = y.at(-1)!, prev = y.at(-2)!
  const mean4 = y.slice(-4).reduce((a, b) => a + b, 0) / 4
  const smooth = (a: number) => y.slice(1).reduce((l, v) => a * v + (1 - a) * l, y[0])
  const h = (f: (k: number) => number) => Array.from({ length: 8 }, (_, k) => Math.max(0, f(k + 1)))
  switch (m) {
    case 'naive': return h(() => last)
    case 'mean4': return h(() => mean4)
    case 'ses': return h(() => smooth(cfg.alpha as number))
    case 'holt': { const a = cfg.alpha as number; const lvl = smooth(a); const b = (last - y.at(-5)!) / 4; return h((k) => lvl + b * 0.9 * (1 - 0.9 ** k) / 0.1) }
    case 'arima': return h((k) => last + (last - prev) * (1 - 0.5 ** k))
    default: { const w = (cfg.rounds as number) / 30; return h((k) => mean4 + ((last - mean4) * (0.6 + 0.2 * w) + 2.2 * w * k) * (m === 'xgboost' ? 1 : 0.9)) }
  }
}

const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length
interface Cell { e: number; actual: number; band: { hit: boolean; width: number } | null }
function score(cells: Cell[], naiveMae: number | undefined, naive: boolean): LabMetrics {
  const bands = cells.flatMap((c) => (c.band ? [c.band] : []))
  const mae = mean(cells.map((c) => c.e)), total = cells.reduce((s, c) => s + c.actual, 0)
  return {
    n: cells.length, mae, rmse: Math.sqrt(mean(cells.map((c) => c.e * c.e))), wape_pct: total === 0 ? null : (100 * mae * cells.length) / total,
    skill: naive ? (mae === 0 ? null : 0) : naiveMae === 0 || naiveMae === undefined ? null : 1 - mae / naiveMae,
    interval_n: bands.length, coverage: bands.length ? bands.filter((b) => b.hit).length / bands.length : null, mean_width: bands.length ? mean(bands.map((b) => b.width)) : null,
  }
}

function build() {
  const trainEnd = N - 8 - 8 * K
  const at = { validation: Array.from({ length: K }, (_, f) => trainEnd + 8 * f), exploratory_tail: [N - 8] }
  const weekStart = (i: number) => addDays(FIRST_MONDAY, 7 * i)
  const folds = {} as Record<LabModel, Record<LabSplit, { folds: LabFold[]; cells: Cell[][] }>>
  for (const m of LAB_MODELS) {
    const grid = FROZEN_MODELS[m] as readonly Record<string, unknown>[]
    const prior: number[][] = [] // validation absolute errors per fold and lead
    folds[m] = { validation: { folds: [], cells: [] }, exploratory_tail: { folds: [], cells: [] } }
    for (const split of ['validation', 'exploratory_tail'] as const) {
      at[split].forEach((t, i) => {
        const origins = [3, 2, 1].map((j) => t - 8 * j).filter((x) => x >= 14)
        const tuned = TUNED.includes(m)
        const inner = tuned ? grid.map((cfg) => mean(origins.map((o) => mean(forecast(m, cfg, orders.slice(0, o)).map((p, k) => Math.abs(orders[o + k] - p)))))) : []
        const cfg = grid[tuned ? inner.indexOf(Math.min(...inner)) : 0]
        const pred = forecast(m, cfg, orders.slice(0, t))
        const n = split === 'validation' ? i : K
        const cells = pred.map((p, k): Cell => {
          const actual = orders[t + k], r = n >= 4 ? prior.slice(0, n).map((e) => e[k]).sort((a, b) => a - b)[Math.ceil((4 * (n + 1)) / 5) - 1] : 0
          return { e: Math.abs(actual - p), actual, band: n >= 4 ? { hit: actual >= Math.max(0, p - r) && actual <= p + r, width: p + r - Math.max(0, p - r) } : null }
        })
        if (split === 'validation') prior.push(cells.map((c) => c.e))
        const r = (k: number) => prior.slice(0, n).map((e) => e[k]).sort((a, b) => a - b)[Math.ceil((4 * (n + 1)) / 5) - 1]
        folds[m][split].cells.push(cells)
        folds[m][split].folds.push({
          cutoff: weekStart(t), train_weeks: t, config: cfg, inner_origins: tuned ? origins : [], inner_mae: inner, metrics: null as unknown as LabMetrics,
          timing: { tuning_ms: tuned ? 12 * origins.length * grid.length : 0, fit_ms: 3 + LAB_MODELS.indexOf(m), inference_ms: 1 },
          calibration_n: n,
          points: pred.map((p, k) => ({
            week_start: weekStart(t + k), lead: k + 1, actual: orders[t + k], predicted: p,
            interval: n >= 4 ? { target: 0.8 as const, lower: Math.max(0, p - r(k)), upper: p + r(k) } : null,
          })),
        })
      })
    }
  }
  for (const m of LAB_MODELS) for (const s of ['validation', 'exploratory_tail'] as const) {
    folds[m][s].folds.forEach((f, i) => { f.metrics = score(folds[m][s].cells[i], mean(folds.naive[s].cells[i].map((c) => c.e)), m === 'naive') })
  }
  const result = (m: LabModel, s: LabSplit): LabModelResult => {
    const { cells, folds: fs } = folds[m][s], nv = folds.naive[s].cells
    return {
      model: m, pooled: score(cells.flat(), mean(nv.flat().map((c) => c.e)), m === 'naive'),
      by_lead: Array.from({ length: 8 }, (_, k) => score(cells.map((c) => c[k]), mean(nv.map((c) => c[k].e)), m === 'naive')),
      timing_totals_ms: { tuning_ms: fs.reduce((x, f) => x + f.timing.tuning_ms, 0), fit_ms: fs.reduce((x, f) => x + f.timing.fit_ms, 0), inference_ms: fs.reduce((x, f) => x + f.timing.inference_ms, 0) },
    }
  }
  const val = LAB_MODELS.map((m) => result(m, 'validation'))
  const ranked = [...val].sort((a, b) => a.pooled.mae - b.pooled.mae || LAB_MODELS.indexOf(a.model) - LAB_MODELS.indexOf(b.model))
  const order = ranked.map((r) => r.model)
  const split = (s: LabSplit, start: number, end: number): LabComparison['validation'] => ({
    start_date: weekStart(start), end_date: weekStart(end), fold_count: at[s].length, models: order.map((m) => result(m, s)),
  })
  const identity = { run_id: MOCK_RUN_ID, dataset_version: 'synthetic-lab-v1', revision_sha256: 'b2'.repeat(32), benchmark: 'DP-04B V2', source: 'synthetic', usage: 'historical_evaluation_only', horizon_weeks: 8, selected: order[0], warnings: ['historical_only', 'known_tail', 'few_calibration_folds'] } as LabComparison['identity']
  const blocks = Math.floor(N / 8), sum = (a: number, b: number) => orders.slice(a, b).reduce((x, y) => x + y, 0)
  const comparison: LabComparison = {
    identity,
    manifest: { protocol_commit: PROTOCOL_COMMIT, settings: structuredClone(FROZEN_SETTINGS) as unknown as Record<string, unknown>, python: '3.12.0', machine: 'synthetic', packages: { 'synthetic-fixture': '1' } },
    weekly_actuals: orders.map((o, i) => ({ week_start: weekStart(i), orders_placed: o, active_days: 7, phase: i < trainEnd ? 'initial_training' : i < N - 8 ? 'validation' : 'exploratory_tail' })),
    diagnostics: {
      coverage_start: addDays(FIRST_MONDAY, -1), coverage_end: addDays(FIRST_MONDAY, 7 * N + 3), leading_orders: 0, trailing_orders: 0, zero_weeks: 0,
      blocks: Array.from({ length: blocks }, (_, b) => {
        const a = N - 8 * blocks + 8 * b, prev = b === 0 ? 0 : sum(a - 8, a)
        return { start: weekStart(a), orders: sum(a, a + 8), active_days: 56, zero_weeks: 0, change_pct: prev === 0 ? null : 100 * (sum(a, a + 8) / prev - 1) }
      }),
    },
    validation: split('validation', trainEnd, N - 8),
    exploratory_tail: split('exploratory_tail', N - 8, N),
    sensitivity_only: at.validation.map((t, omit) => {
      const maes = Object.fromEntries(LAB_MODELS.map((m) => [m, mean(folds[m].validation.folds.filter((_, f) => f !== omit).map((f) => f.metrics.mae))])) as Record<LabModel, number>
      return { omitted: weekStart(t), winner: [...LAB_MODELS].sort((a, b) => maes[a] - maes[b] || LAB_MODELS.indexOf(a) - LAB_MODELS.indexOf(b))[0], mae: maes }
    }),
  }
  const backtests: LabBacktest[] = LAB_MODELS.flatMap((m) => (['validation', 'exploratory_tail'] as const).map((s) => ({ identity, model: m, split: s, folds: folds[m][s].folds })))
  return { comparison, backtests }
}

let cached: ReturnType<typeof build> | undefined
/** Deterministic fixture; callers get a deep copy so tests may mutate it. */
export const labFixture = () => structuredClone((cached ??= build()))

const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'))
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')) })
  })

export type LabScenario = 'error' | 'unavailable' | 'slow'

export function createMockLabApi(scenario?: LabScenario, opts: { latency?: number } = {}): LabTransport {
  const latency = scenario === 'slow' ? 2500 : (opts.latency ?? 280)
  const fx = labFixture()
  const guard = async (signal?: AbortSignal) => {
    await wait(latency, signal)
    if (scenario === 'unavailable') throw new ApiError(503, 'DATA_UNAVAILABLE', 'The Forecasting Lab run is unavailable.', 'demo-request-01')
    if (scenario === 'error') throw new ApiError(500, 'INTERNAL_ERROR', 'An unexpected error occurred.', 'demo-request-01')
  }
  return {
    async getComparison(s) { await guard(s); return structuredClone(fx.comparison) },
    async getBacktest(runId, model, split, s) {
      await guard(s)
      if (runId !== MOCK_RUN_ID) throw new ApiError(503, 'DATA_UNAVAILABLE', 'The Forecasting Lab run is unavailable.', 'demo-request-01')
      return structuredClone(fx.backtests.find((b) => b.model === model && b.split === split))
    },
  }
}
