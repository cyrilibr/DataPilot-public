import { ApiError } from './errors'
import { addDays, diffDays, isDate, weekday } from '../lib/dates'
import { LAB_MODELS, LAB_SPLITS, type LabApi, type LabTransport, type LabBacktest, type LabComparison, type LabIdentity, type LabMetrics, type LabModel, type LabSplit } from './lab-types'

// Runtime validation of the frozen Forecasting Lab contract (docs/FORECASTING_LAB_API.md, "Cross-field validation").
// Anything off becomes a readable BAD_RESPONSE; a backtest from another run becomes SNAPSHOT_CHANGED.
// run_id is an opaque identity compared by equality: JSON.parse cannot tell 5.0 from 5, so the server's digest is not recomputed here.
const bad = (what: string, why: string): never => {
  throw new ApiError(200, 'BAD_RESPONSE', `The API returned unexpected Forecasting Lab data (${what}: ${why}). Try again, or contact support.`)
}
type Obj = Record<string, unknown>
const TOL = 1e-9
const close = (a: number, b: number) => Math.abs(a - b) <= TOL * Math.max(1, Math.abs(a), Math.abs(b))
const obj = (v: unknown, what: string): Obj => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : bad(what, 'expected an object'))
const arr = (v: unknown, what: string, lo: number, hi: number): unknown[] => (Array.isArray(v) && v.length >= lo && v.length <= hi ? v : bad(what, `expected ${lo === hi ? lo : `${lo} to ${hi}`} items`))
const exact = (o: Obj, keys: string[], what: string) => {
  const extra = Object.keys(o).filter((k) => !keys.includes(k))
  const missing = keys.filter((k) => !(k in o))
  if (extra.length || missing.length) bad(what, extra.length ? `unexpected field ${extra[0]}` : `missing field ${missing[0]}`)
}
const num = (v: unknown, what: string, lo = -Infinity, hi = Infinity) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : bad(what, 'expected a finite number in range'))
const int = (v: unknown, what: string, lo: number, hi: number) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= lo && v <= hi ? v : bad(what, `expected an integer from ${lo} to ${hi}`))
const nullable = (v: unknown, f: (x: unknown) => number) => (v === null ? null : f(v))
const text = (v: unknown, what: string, max = 256) => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : bad(what, 'expected text'))
const date = (v: unknown, what: string) => (typeof v === 'string' && isDate(v) ? v : bad(what, 'expected a YYYY-MM-DD date'))
const digest = (v: unknown, what: string) => (typeof v === 'string' && /^[0-9a-f]{64}$/.test(v) ? v : bad(what, 'expected a 64-character lowercase hex digest'))
const model = (v: unknown, what: string) => (LAB_MODELS.includes(v as LabModel) ? (v as LabModel) : bad(what, 'unknown model'))
const canon = (v: unknown): string => (Array.isArray(v) ? `[${v.map(canon)}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon((v as Obj)[k])}`)}}` : JSON.stringify(v))
const same = (a: unknown, b: unknown) => canon(a) === canon(b)

export const FROZEN_MODELS = {
  naive: [{}], mean4: [{ window: 4 }], ses: [{ alpha: 0.3 }, { alpha: 0.7 }],
  holt: [{ alpha: 0.3, beta: 0.1, phi: 0.9 }, { alpha: 0.7, beta: 0.1, phi: 0.9 }], arima: [{ order: [1, 1, 0], trend: 'n' }],
  xgboost: [{ rounds: 10 }, { rounds: 30 }], lightgbm: [{ rounds: 10 }, { rounds: 30 }],
} as const
export const FROZEN_SETTINGS = {
  benchmark: 'DP-04B V2', reference: '3ac79913342538e81e89c76978a48c9c224719eb', horizon: 8, min_train: 26, min_inner: 14, max_inner_folds: 3, step: 8,
  selection: 'pooled validation MAE, ties in listed order', interval_target: 0.8, interval_min_folds: 4,
  interval_method: 'prior outer absolute errors by lead, ceil((n+1)*0.8)', tail: 'exploratory_only', sensitivity: 'leave one validation block out of scoring only',
  seed: 42, threads: 1, models: FROZEN_MODELS,
  trees: { learning_rate: 0.05, depth: 2, min_leaf: 4, features: ['lag1', 'lag1-lag2', 'lag2-lag3', 'lag1-mean4'], target: 'first difference', strategy: 'recursive' },
}
export const PROTOCOL_COMMIT = 'f5568540a53ad2fa85b0ca0005f3ff15a6759243'
const BASE_WARNINGS = ['historical_only', 'known_tail', 'few_calibration_folds']
const OLIST_WARNINGS = [...BASE_WARNINGS, 'coverage_shift', 'undercoverage']
const TUNED: readonly LabModel[] = ['ses', 'holt', 'xgboost', 'lightgbm']

function identity(v: unknown): LabIdentity {
  const o = obj(v, 'identity')
  exact(o, ['run_id', 'dataset_version', 'revision_sha256', 'benchmark', 'source', 'usage', 'horizon_weeks', 'selected', 'warnings'], 'identity')
  digest(o.run_id, 'identity.run_id'); digest(o.revision_sha256, 'identity.revision_sha256'); text(o.dataset_version, 'identity.dataset_version')
  if (o.benchmark !== 'DP-04B V2') bad('identity.benchmark', 'unsupported benchmark')
  if (o.usage !== 'historical_evaluation_only') bad('identity.usage', 'expected historical_evaluation_only')
  if (o.horizon_weeks !== 8) bad('identity.horizon_weeks', 'expected 8')
  if (o.source !== 'olist' && o.source !== 'synthetic') bad('identity.source', 'unknown source')
  model(o.selected, 'identity.selected')
  if (!same(o.warnings, o.source === 'olist' ? OLIST_WARNINGS : BASE_WARNINGS)) bad('identity.warnings', 'unexpected warnings for this source')
  return o as unknown as LabIdentity
}

function manifest(v: unknown) {
  const o = obj(v, 'manifest')
  exact(o, ['protocol_commit', 'settings', 'python', 'machine', 'packages'], 'manifest')
  if (o.protocol_commit !== PROTOCOL_COMMIT) bad('manifest.protocol_commit', 'not the frozen protocol')
  if (!same(o.settings, FROZEN_SETTINGS)) bad('manifest.settings', 'differ from the frozen protocol settings')
  if (typeof o.python !== 'string' || !/^\d+\.\d+\.\d+$/.test(o.python)) bad('manifest.python', 'expected a version')
  text(o.machine, 'manifest.machine', 64)
  const pk = obj(o.packages, 'manifest.packages')
  if (!Object.keys(pk).length || Object.values(pk).some((x) => typeof x !== 'string' || !x)) bad('manifest.packages', 'expected package versions')
}

/** Metric block shared by pooled, per-lead and per-fold scores. Nullability is exact. */
function metrics(v: unknown, what: string, n: number, maxIntervals: number): LabMetrics {
  const o = obj(v, what)
  exact(o, ['n', 'mae', 'rmse', 'wape_pct', 'skill', 'interval_n', 'coverage', 'mean_width'], what)
  int(o.n, `${what}.n`, n, n)
  const mae = num(o.mae, `${what}.mae`, 0), rmse = num(o.rmse, `${what}.rmse`, 0)
  if (rmse < mae && !close(rmse, mae)) bad(what, 'rmse is below mae')
  nullable(o.wape_pct, (x) => num(x, `${what}.wape_pct`, 0)); nullable(o.skill, (x) => num(x, `${what}.skill`, -Infinity, 1))
  const k = int(o.interval_n, `${what}.interval_n`, 0, maxIntervals)
  const cov = nullable(o.coverage, (x) => num(x, `${what}.coverage`, 0, 1)), width = nullable(o.mean_width, (x) => num(x, `${what}.mean_width`, 0))
  if ((k === 0) !== (cov === null) || (k === 0) !== (width === null)) bad(what, 'coverage and width must be null exactly when there are no bands')
  return o as unknown as LabMetrics
}
const timing = (v: unknown, what: string) => {
  const o = obj(v, what)
  exact(o, ['tuning_ms', 'fit_ms', 'inference_ms'], what)
  return [num(o.tuning_ms, `${what}.tuning_ms`, 0), num(o.fit_ms, `${what}.fit_ms`, 0), num(o.inference_ms, `${what}.inference_ms`, 0)] as const
}

export function parseComparison(v: unknown): LabComparison {
  const o = obj(v, 'comparison')
  exact(o, ['identity', 'manifest', 'weekly_actuals', 'diagnostics', 'validation', 'exploratory_tail', 'sensitivity_only'], 'comparison')
  const id = identity(o.identity)
  manifest(o.manifest)

  // Weekly series: Monday-aligned, gap-free, interior to coverage, phases follow N and K.
  const weeks = arr(o.weekly_actuals, 'weekly_actuals', 50, 110).map((w, i) => {
    const wo = obj(w, `weekly_actuals[${i}]`)
    exact(wo, ['week_start', 'orders_placed', 'active_days', 'phase'], `weekly_actuals[${i}]`)
    const orders = int(wo.orders_placed, `weekly_actuals[${i}].orders_placed`, 0, Number.MAX_SAFE_INTEGER)
    const days = int(wo.active_days, `weekly_actuals[${i}].active_days`, 0, 7)
    if (days > Math.min(7, orders) || (days === 0) !== (orders === 0)) bad(`weekly_actuals[${i}]`, 'active days disagree with orders')
    return { start: date(wo.week_start, `weekly_actuals[${i}].week_start`), orders, days, phase: wo.phase }
  })
  const N = weeks.length
  if (id.source === 'olist' && N !== 110) bad('weekly_actuals', 'Olist requires 110 weeks')
  const K = Math.floor((N - 8 - 26) / 8)
  const trainEnd = N - 8 - 8 * K
  weeks.forEach((w, i) => {
    if (i === 0 ? weekday(w.start) !== 1 : w.start !== addDays(weeks[0].start, 7 * i)) bad(`weekly_actuals[${i}]`, 'weeks must be consecutive Mondays')
    if (w.phase !== (i < trainEnd ? 'initial_training' : i < N - 8 ? 'validation' : 'exploratory_tail')) bad(`weekly_actuals[${i}].phase`, 'unexpected phase label')
  })
  const stop = addDays(weeks[0].start, 7 * N)

  const dg = obj(o.diagnostics, 'diagnostics')
  exact(dg, ['coverage_start', 'coverage_end', 'leading_orders', 'trailing_orders', 'zero_weeks', 'blocks'], 'diagnostics')
  const cs = date(dg.coverage_start, 'diagnostics.coverage_start'), ce = date(dg.coverage_end, 'diagnostics.coverage_end')
  const firstMonday = addDays(cs, ((8 - weekday(cs)) % 7) || 7) // first Monday strictly after the start edge
  const lastDayGap = diffDays(stop, addDays(ce, -1)) // the next week must touch the final covered day
  if (weeks[0].start !== firstMonday || lastDayGap < 0 || lastDayGap > 6) bad('weekly_actuals', 'weeks are not the interior weeks of coverage')
  int(dg.leading_orders, 'diagnostics.leading_orders', 0, Number.MAX_SAFE_INTEGER); int(dg.trailing_orders, 'diagnostics.trailing_orders', 0, Number.MAX_SAFE_INTEGER)
  if (dg.zero_weeks !== weeks.filter((w) => w.orders === 0).length) bad('diagnostics.zero_weeks', 'does not match the weekly series')
  const nb = Math.floor(N / 8)
  const blocks = arr(dg.blocks, 'diagnostics.blocks', nb, nb)
  blocks.forEach((b, i) => {
    const bo = obj(b, `diagnostics.blocks[${i}]`)
    exact(bo, ['start', 'orders', 'active_days', 'zero_weeks', 'change_pct'], `diagnostics.blocks[${i}]`)
    const part = weeks.slice(N - 8 * nb + 8 * i, N - 8 * nb + 8 * i + 8)
    const orders = part.reduce((s, w) => s + w.orders, 0)
    if (bo.start !== part[0].start || bo.orders !== orders || bo.active_days !== part.reduce((s, w) => s + w.days, 0) || bo.zero_weeks !== part.filter((w) => w.orders === 0).length) bad(`diagnostics.blocks[${i}]`, 'does not match the weekly series')
    const prev = i === 0 ? 0 : weeks.slice(N - 8 * nb + 8 * (i - 1), N - 8 * nb + 8 * i).reduce((s, w) => s + w.orders, 0)
    if (prev === 0 ? bo.change_pct !== null : typeof bo.change_pct !== 'number' || !close(bo.change_pct, 100 * (orders / prev - 1))) bad(`diagnostics.blocks[${i}].change_pct`, 'does not match the previous block')
  })

  // Splits: ranges, fold counts, leaderboard order and metric arithmetic against the weekly actuals.
  const cutoffs = (split: LabSplit) => (split === 'validation' ? Array.from({ length: K }, (_, f) => trainEnd + 8 * f) : [N - 8])
  const rank = (a: LabModel, b: LabModel, mae: (m: LabModel) => number) => mae(a) - mae(b) || LAB_MODELS.indexOf(a) - LAB_MODELS.indexOf(b)
  const naiveOf = new Map<LabSplit, { pooled: number; lead: number[] }>()
  const order: Record<LabSplit, LabModel[]> = { validation: [], exploratory_tail: [] }
  for (const split of LAB_SPLITS) {
    const so = obj(o[split], split)
    exact(so, ['start_date', 'end_date', 'fold_count', 'models'], split)
    const at = cutoffs(split)
    const [from, to] = split === 'validation' ? [weeks[trainEnd].start, weeks[N - 8].start] : [weeks[N - 8].start, stop]
    if (so.start_date !== from || so.end_date !== to || so.fold_count !== at.length) bad(split, 'range or fold count does not match the weekly series')
    const results = arr(so.models, `${split}.models`, 7, 7).map((m, i) => {
      const mo = obj(m, `${split}.models[${i}]`)
      exact(mo, ['model', 'pooled', 'by_lead', 'timing_totals_ms'], `${split}.models[${i}]`)
      const name = model(mo.model, `${split}.models[${i}].model`)
      timing(mo.timing_totals_ms, `${split}.${name}.timing_totals_ms`)
      const pooled = metrics(mo.pooled, `${split}.${name}.pooled`, 8 * at.length, 8 * at.length)
      const leads = arr(mo.by_lead, `${split}.${name}.by_lead`, 8, 8).map((l, j) => metrics(l, `${split}.${name}.by_lead[${j}]`, at.length, at.length))
      const sums = leads.map((_, j) => at.reduce((s, c) => s + weeks[c + j].orders, 0))
      const wape = (x: LabMetrics, n: number, actual: number) => (actual === 0 ? x.wape_pct === null : x.wape_pct !== null && close(x.wape_pct, (100 * x.mae * n) / actual))
      if (!wape(pooled, pooled.n, sums.reduce((a, b) => a + b, 0)) || leads.some((l, j) => !wape(l, l.n, sums[j]))) bad(`${split}.${name}`, 'WAPE does not match the weekly actuals')
      const mean = (f: (l: LabMetrics) => number) => leads.reduce((s, l) => s + f(l), 0) / 8
      const k = leads.reduce((s, l) => s + l.interval_n, 0)
      if (!close(pooled.mae, mean((l) => l.mae)) || !close(pooled.rmse ** 2, mean((l) => l.rmse ** 2)) || pooled.interval_n !== k) bad(`${split}.${name}.pooled`, 'does not reconcile with the lead metrics')
      if (k > 0 && (!close(pooled.coverage! * k, leads.reduce((s, l) => s + (l.coverage ?? 0) * l.interval_n, 0)) || !close(pooled.mean_width! * k, leads.reduce((s, l) => s + (l.mean_width ?? 0) * l.interval_n, 0)))) bad(`${split}.${name}.pooled`, 'interval scores do not reconcile with the lead metrics')
      return { name, pooled, leads, mae: pooled.mae }
    })
    if (new Set(results.map((r) => r.name)).size !== 7) bad(`${split}.models`, 'each model must appear exactly once')
    const naive = results.find((r) => r.name === 'naive')!
    naiveOf.set(split, { pooled: naive.pooled.mae, lead: naive.leads.map((l) => l.mae) })
    const skillOk = (x: LabMetrics, base: number) => (base === 0 ? x.skill === null : x.skill !== null && close(x.skill, 1 - x.mae / base))
    for (const r of results) {
      const nv = naiveOf.get(split)!
      if (!skillOk(r.pooled, nv.pooled) || r.leads.some((l, j) => !skillOk(l, nv.lead[j]))) bad(`${split}.${r.name}`, 'skill does not match the naive baseline')
    }
    order[split] = results.map((r) => r.name)
    const byMae = new Map(results.map((r) => [r.name, r.mae]))
    if (split === 'validation' && !same(order.validation, [...order.validation].sort((a, b) => rank(a, b, (m) => byMae.get(m)!)))) bad('validation.models', 'not in leaderboard order')
  }
  if (!same(order.exploratory_tail, order.validation)) bad('exploratory_tail.models', 'must keep the validation order')
  if (id.selected !== order.validation[0]) bad('identity.selected', 'is not the validation leaderboard winner')

  const sens = arr(o.sensitivity_only, 'sensitivity_only', K, K)
  sens.forEach((s, i) => {
    const so = obj(s, `sensitivity_only[${i}]`)
    exact(so, ['omitted', 'winner', 'mae'], `sensitivity_only[${i}]`)
    const mae = obj(so.mae, `sensitivity_only[${i}].mae`)
    exact(mae, [...LAB_MODELS], `sensitivity_only[${i}].mae`)
    const win = [...LAB_MODELS].sort((a, b) => rank(a, b, (m) => num(mae[m], `sensitivity_only[${i}].mae.${m}`, 0)))[0]
    if (so.omitted !== weeks[trainEnd + 8 * i].start || so.winner !== win) bad(`sensitivity_only[${i}]`, 'omitted block or winner is inconsistent')
  })
  return o as unknown as LabComparison
}

export interface BacktestRequest { cmp: LabComparison; model: LabModel; split: LabSplit }

export function parseBacktest(v: unknown, want: BacktestRequest): LabBacktest {
  const { cmp, model: name, split } = want
  const o = obj(v, 'backtest')
  exact(o, ['identity', 'model', 'split', 'folds'], 'backtest')
  const id = identity(o.identity)
  if (id.run_id !== cmp.identity.run_id) throw new ApiError(200, 'SNAPSHOT_CHANGED', 'The Forecasting Lab run changed while loading. Try again.')
  if (!same(id, cmp.identity)) bad('backtest.identity', 'differs from the comparison identity')
  if (o.model !== name || o.split !== split) bad('backtest', `answered ${String(o.model)}/${String(o.split)}, not ${name}/${split}`)

  const weeks = cmp.weekly_actuals, N = weeks.length, K = cmp.validation.fold_count, trainEnd = N - 8 - 8 * K
  const at = split === 'validation' ? Array.from({ length: K }, (_, f) => trainEnd + 8 * f) : [N - 8]
  const grid = FROZEN_MODELS[name] as readonly Obj[]
  const folds = arr(o.folds, 'backtest.folds', at.length, at.length)
  const errs: number[][] = [] // errs[fold][lead] = absolute error
  const sum = [0, 0, 0]
  type Cell = { e: number; band: { hit: boolean; width: number } | null }
  const cells: Cell[][] = [] // cells[fold][lead]
  folds.forEach((f, i) => {
    const w = `folds[${i}]`
    const fo = obj(f, w)
    exact(fo, ['cutoff', 'train_weeks', 'config', 'inner_origins', 'inner_mae', 'metrics', 'timing', 'calibration_n', 'points'], w)
    if (fo.cutoff !== weeks[at[i]].week_start || fo.train_weeks !== at[i]) bad(w, 'cutoff or training length does not match the weekly series')
    // Inner scoring: tuned models carry the latest <=3 disjoint blocks with >=14 training weeks and one loss per grid entry.
    const origins = [3, 2, 1].map((j) => at[i] - 8 * j).filter((x) => x >= 14)
    const tuned = TUNED.includes(name)
    if (!same(fo.inner_origins, tuned ? origins : [])) bad(`${w}.inner_origins`, 'unexpected inner origins for this model')
    let pick = 0
    if (tuned) {
      const losses = arr(fo.inner_mae, `${w}.inner_mae`, grid.length, grid.length).map((x, j) => num(x, `${w}.inner_mae[${j}]`, 0))
      pick = losses.indexOf(Math.min(...losses))
    } else arr(fo.inner_mae, `${w}.inner_mae`, 0, 0)
    if (!same(fo.config, grid[pick])) bad(`${w}.config`, 'is not the frozen configuration selected by the inner scores')
    const t = timing(fo.timing, `${w}.timing`)
    t.forEach((x, j) => { sum[j] += x })
    if (fo.calibration_n !== (split === 'validation' ? i : K)) bad(`${w}.calibration_n`, 'does not count the prior validation folds')
    const n = fo.calibration_n as number

    const pts = arr(fo.points, `${w}.points`, 8, 8).map((p, j) => {
      const pw = `${w}.points[${j}]`
      const po = obj(p, pw)
      exact(po, ['week_start', 'lead', 'actual', 'predicted', 'interval'], pw)
      if (po.lead !== j + 1 || po.week_start !== weeks[at[i] + j].week_start || po.actual !== weeks[at[i] + j].orders_placed) bad(pw, 'lead, date or actual does not match the weekly series')
      const predicted = num(po.predicted, `${pw}.predicted`, 0)
      let interval = null as { lower: number; upper: number } | null
      if (n < 4) { if (po.interval !== null) bad(`${pw}.interval`, 'bands start after four calibration folds') }
      else {
        const io = obj(po.interval, `${pw}.interval`)
        exact(io, ['target', 'lower', 'upper'], `${pw}.interval`)
        if (io.target !== 0.8) bad(`${pw}.interval.target`, 'expected 0.8')
        const lower = num(io.lower, `${pw}.interval.lower`, 0), upper = num(io.upper, `${pw}.interval.upper`, 0)
        if (lower > predicted || upper < predicted) bad(`${pw}.interval`, 'does not surround the prediction')
        if (split === 'validation') {
          const prior = errs.slice(0, n).map((e) => e[j]).sort((a, b) => a - b)
          const r = prior[Math.ceil((4 * (n + 1)) / 5) - 1]
          if (!close(upper, predicted + r) || !close(lower, Math.max(0, predicted - r))) bad(`${pw}.interval`, 'does not match the conformal radius of earlier folds')
        } else if (lower > 0 ? !close(predicted - lower, upper - predicted) : upper - predicted < predicted && !close(upper - predicted, predicted)) {
          // Geometry only: an unclipped band is symmetric, a band clipped at zero has a radius of at least the prediction.
          // Without the validation errors the radius itself is not independently recomputed here.
          bad(`${pw}.interval`, lower > 0 ? 'is not symmetric around the prediction' : 'is clipped at zero with a radius smaller than the prediction')
        }
        interval = { lower, upper }
      }
      return { actual: po.actual as number, predicted, interval }
    })
    errs.push(pts.map((p) => Math.abs(p.actual - p.predicted)))
    cells.push(pts.map((p, j) => ({ e: errs[i][j], band: p.interval && { hit: p.actual >= p.interval.lower && p.actual <= p.interval.upper, width: p.interval.upper - p.interval.lower } })))

    // Fold metrics recomputed from the points, including skill against persisted naive.
    const m = metrics(fo.metrics, `${w}.metrics`, 8, 8)
    const abs = errs[i]
    const bands = pts.filter((p) => p.interval)
    const hits = bands.filter((p) => p.actual >= p.interval!.lower && p.actual <= p.interval!.upper).length
    const total = pts.reduce((s, p) => s + p.actual, 0)
    // Skill baseline: naive persistence rebuilt from the known pre-cutoff week, repeated over all eight leads.
    const persisted = weeks[at[i] - 1].orders_placed
    const naiveAbs = pts.reduce((s, p) => s + Math.abs(p.actual - persisted), 0), sumAbs = abs.reduce((a, b) => a + b, 0)
    const ok = close(m.mae, abs.reduce((a, b) => a + b, 0) / 8) && close(m.rmse, Math.sqrt(abs.reduce((a, b) => a + b * b, 0) / 8)) && m.interval_n === bands.length
      && (total === 0 ? m.wape_pct === null : m.wape_pct !== null && close(m.wape_pct, (100 * abs.reduce((a, b) => a + b, 0)) / total))
      && (bands.length === 0 || (close(m.coverage!, hits / bands.length) && close(m.mean_width!, bands.reduce((s, p) => s + p.interval!.upper - p.interval!.lower, 0) / bands.length)))
      && (naiveAbs === 0 ? m.skill === null : m.skill !== null && close(m.skill, 1 - sumAbs / naiveAbs))
    if (!ok) bad(`${w}.metrics`, 'do not match the points')
  })

  // Reconcile the split result in the comparison with this model's folds.
  const res = cmp[split].models.find((r) => r.model === name)!
  const check = (m: LabMetrics, c: Cell[], what: string) => {
    const bands = c.flatMap((x) => (x.band ? [x.band] : []))
    if (!close(m.mae, c.reduce((s, x) => s + x.e, 0) / c.length) || !close(m.rmse, Math.sqrt(c.reduce((s, x) => s + x.e * x.e, 0) / c.length)) || m.interval_n !== bands.length
      || (bands.length > 0 && (!close(m.coverage!, bands.filter((x) => x.hit).length / bands.length) || !close(m.mean_width!, bands.reduce((s, x) => s + x.width, 0) / bands.length)))) bad(what, 'folds do not reconcile with the comparison')
  }
  res.by_lead.forEach((m, j) => check(m, cells.map((f) => f[j]), `${split}.${name}.by_lead[${j}]`))
  check(res.pooled, cells.flat(), `${split}.${name}.pooled`)
  const tt = res.timing_totals_ms
  if (![tt.tuning_ms, tt.fit_ms, tt.inference_ms].every((x, j) => close(x, sum[j]))) bad(`${split}.${name}.timing_totals_ms`, 'does not equal the fold timings')
  return o as unknown as LabBacktest
}

/** Wraps a raw transport so every response is checked before it reaches state. A backtest is only valid against the comparison it was requested for. */
export function validatedLab(raw: LabTransport): LabApi {
  return {
    getComparison: async (s) => parseComparison(await raw.getComparison(s)),
    getBacktest: async (cmp, m, sp, s) => parseBacktest(await raw.getBacktest(cmp.identity.run_id, m, sp, s), { cmp, model: m, split: sp }),
  }
}
