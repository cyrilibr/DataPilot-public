import type { ApiError } from '../api/errors'
import type { LabBacktest, LabComparison, LabMetrics, LabModel, LabSplit } from '../api/lab-types'
import type { EvidenceItem, EvidenceSource, Provenance } from '../state/evidence'
import { addDays, longDate } from './dates'
import { UNAVAILABLE } from './format'
import { coverageStats } from './labChart'
import { NAMES, WARNINGS } from './labText'

export const SPLIT_NAME: Record<LabSplit, string> = { validation: 'Historical validation', exploratory_tail: 'Exploratory tail' }
const n1 = (v: number) => v.toLocaleString('en-US', { maximumFractionDigits: 1, minimumFractionDigits: 1 })
const opt = (v: number | null, f: (x: number) => string = n1) => (v === null ? UNAVAILABLE : f(v))
export const short = (s: string) => `${s.slice(0, 8)}…${s.slice(-6)}`
export const cfgText = (c: Record<string, unknown>) => (Object.keys(c).length ? Object.entries(c).map(([k, v]) => `${k} ${JSON.stringify(v)}`).join(', ') : 'none')
/** "25 of 40 weeks, 62.5%". Null coverage means no band was scored, which is not a 0% result. */
export const coverageFact = (m: LabMetrics) => (m.coverage === null ? 'No bands yet' : `${Math.round(m.coverage * m.interval_n)} of ${m.interval_n} weeks, ${n1(m.coverage * 100)}%`)
const skillText = (m: LabMetrics, model: LabModel) => (model === 'naive' ? 'Baseline' : m.skill === null ? 'Undefined, naive made no error' : `${m.skill > 0 ? '+' : ''}${n1(m.skill * 100)}%`)

export interface LabEvidenceInput {
  cmp: LabComparison
  split: LabSplit
  model: LabModel
  backtest: { data?: LabBacktest; error?: ApiError }
  provenance: Provenance
  previousRun?: string
}

const failed = (e: ApiError) => `failed, ${e.code}${e.requestId ? `, request ${e.requestId}` : ''}`

/**
 * Everything the evidence panel can explain in the Lab, built only from the current comparison and the backtest that matches
 * the current run, model and split. Fold and week items exist only once that backtest has answered; until then the panel falls
 * back to the run scope, which says the folds are pending or failed.
 */
export function labEvidence({ cmp, split, model, backtest, provenance, previousRun }: LabEvidenceInput): EvidenceSource {
  const id = cmp.identity, s = cmp[split], bt = backtest.data
  const run = { label: 'Run', value: short(id.run_id) }, version = { label: 'Dataset version', value: id.dataset_version }, where = { label: 'Split', value: SPLIT_NAME[split] }
  const scoped = [where, run, version]
  const btQuery = `/api/v1/forecasting-lab/backtest?run_id=${id.run_id}&model=${model}&split=${split}`
  const btState = bt ? 'answered' : backtest.error ? failed(backtest.error) : 'pending'
  const cmpRaw = 'GET /api/v1/forecasting-lab/comparison  (answered)'
  const range = `${s.start_date} to ${s.end_date}`
  const stats = coverageStats(cmp)
  const historical = split === 'validation' ? 'Historical validation: these weeks chose the model, and nothing here forecasts future orders.' : WARNINGS.known_tail

  const scope: EvidenceItem = {
    id: 'scope', kind: 'Forecast run', title: 'Forecasting Lab run',
    summary: `${SPLIT_NAME[split]} of seven models on weekly orders placed, ${longDate(s.start_date)} to the week of ${longDate(addDays(s.end_date, -7))}. A backtest of past weeks, not a forecast of future demand.`,
    why: `Expanding-window backtests: each fold trains on every week before its cutoff and predicts the next eight in one pass. The model with the lowest pooled validation MAE is selected, ties in the frozen model order. 80% intervals come from earlier folds' errors once four folds exist. The exploratory tail never selects or tunes a model.`,
    facts: [
      ...(previousRun ? [{ label: 'Run changed', value: `from ${short(previousRun)} during this session` }] : []),
      { label: 'Run ID', value: id.run_id }, version, { label: 'Source', value: id.source === 'synthetic' ? 'Synthetic fixture' : 'Olist public dataset' },
      { label: 'Benchmark', value: id.benchmark }, { label: 'Protocol commit', value: cmp.manifest.protocol_commit }, { label: 'Evaluator revision', value: id.revision_sha256 },
      where, { label: 'Weeks, end excluded', value: range }, { label: 'Folds', value: String(s.fold_count) }, { label: 'Validation winner', value: NAMES[id.selected] },
      { label: 'Selected model', value: NAMES[model] }, { label: 'Folds for this model', value: bt ? 'Loaded' : backtest.error ? failed(backtest.error).replace(/^f/, 'F') : 'Loading' },
    ],
    raw: [cmpRaw, `GET ${btQuery}  (${btState})`],
    provenance,
  }

  const pooled = (m: LabModel) => s.models.find((r) => r.model === m)!
  const sel = pooled(model).pooled
  const limitations: EvidenceItem = {
    id: 'limitations', kind: 'Limitations', title: 'What these results cannot show',
    summary: WARNINGS.historical_only,
    why: id.warnings.filter((w) => w !== 'historical_only').map((w) => WARNINGS[w]).join(' '),
    facts: [
      { label: `${NAMES[model]} interval coverage`, value: coverageFact(sel) }, { label: 'Interval target', value: '80%, marginal and descriptive' },
      { label: 'Tail volume against the prior 8 weeks', value: stats.tailChangePct === null ? 'No prior orders to compare' : `${stats.tailChangePct > 0 ? '+' : ''}${stats.tailChangePct.toFixed(0)}%` },
      { label: 'Cause of the tail change', value: 'Not established by this experiment' }, ...scoped,
    ],
    raw: [cmpRaw, 'identity.warnings = ' + JSON.stringify(id.warnings)],
    provenance,
  }

  const items: Record<string, EvidenceItem> = { limitations }
  const naiveAll = pooled('naive')
  s.models.forEach((r, rank) => {
    const p = r.pooled
    items[`model:${r.model}`] = {
      id: `model:${r.model}`, kind: `Model, ${SPLIT_NAME[split].toLowerCase()}`, title: NAMES[r.model], value: `${n1(p.mae)} MAE`,
      summary: `${split === 'validation' ? `Ranked ${rank + 1} of 7 by pooled validation MAE` : 'Listed in validation order'}${r.model === id.selected ? ', the validation winner' : ''}. ${r.model === 'naive' ? 'Naive repeats the last observed week and is the skill baseline.' : p.skill === null ? 'Skill is undefined because naive made no error.' : `MAE is ${n1(Math.abs(p.skill) * 100)}% ${p.skill >= 0 ? 'lower' : 'higher'} than naive (${n1(naiveAll.pooled.mae)}) on these past weeks. That is not evidence of future accuracy.`}`,
      why: 'MAE and RMSE are in orders per week. WAPE is total absolute error over total actual orders, undefined when no orders were placed. Skill is 1 minus MAE over the matched naive MAE. Coverage counts scored weeks inside the 80% band.',
      facts: [
        { label: 'MAE', value: n1(p.mae) }, { label: 'RMSE', value: n1(p.rmse) }, { label: 'WAPE', value: opt(p.wape_pct, (v) => `${n1(v)}%`) },
        { label: 'Skill vs naive', value: skillText(p, r.model) }, { label: '80% coverage', value: coverageFact(p) }, { label: 'Mean interval width', value: opt(p.mean_width) },
        { label: 'Target weeks', value: `${p.n}, ${s.fold_count} ${s.fold_count === 1 ? 'fold' : 'folds'} of 8` },
        { label: 'Benchmark time', value: `${n1(r.timing_totals_ms.tuning_ms + r.timing_totals_ms.fit_ms + r.timing_totals_ms.inference_ms)} ms offline` }, ...scoped,
      ],
      raw: [cmpRaw, `${split}.models[${rank}].pooled = ${JSON.stringify(p)}`],
      provenance,
    }
    r.by_lead.forEach((x, j) => {
      const nv = naiveAll.by_lead[j]
      items[`cell:${r.model}:${j + 1}`] = {
        id: `cell:${r.model}:${j + 1}`, kind: 'Model and lead', title: `${NAMES[r.model]}, ${j + 1} ${j ? 'weeks' : 'week'} ahead`, value: `${n1(x.mae)} MAE`,
        summary: `Error of forecasts made ${j + 1} ${j ? 'weeks' : 'week'} after each cutoff, pooled over ${x.n} target weeks. ${r.model === 'naive' ? 'This is the baseline.' : `Naive scored ${n1(nv.mae)} at the same lead.`}`,
        why: 'One score per lead across every fold of the split, taken unchanged from the API. Each lead has only one week per fold, so a few folds decide it.',
        facts: [
          { label: 'MAE', value: n1(x.mae) }, { label: 'Naive MAE', value: n1(nv.mae) }, { label: 'RMSE', value: n1(x.rmse) }, { label: 'WAPE', value: opt(x.wape_pct, (v) => `${n1(v)}%`) },
          { label: 'Skill vs naive', value: skillText(x, r.model) }, { label: '80% coverage', value: coverageFact(x) }, { label: 'Mean interval width', value: opt(x.mean_width) }, ...scoped,
        ],
        raw: [cmpRaw, `${split}.models[${rank}].by_lead[${j}] = ${JSON.stringify(x)}`],
        provenance,
      }
    })
  })

  if (bt) {
    const grid = ((cmp.manifest.settings.models as Record<string, Record<string, unknown>[]> | undefined)?.[bt.model] ?? [])
    bt.folds.forEach((f, i) => {
      const fr = `GET ${btQuery}  (answered)`
      items[`fold:${i}`] = {
        id: `fold:${i}`, kind: `Fold, ${NAMES[bt.model]}`, title: `Fold ${i + 1}, cutoff ${longDate(f.cutoff)}`, value: `${n1(f.metrics.mae)} MAE`,
        summary: `Trained on the ${f.train_weeks} weeks before ${longDate(f.cutoff)} and predicted the next eight at once. ${f.calibration_n >= 4 ? `Its 80% bands come from the ${f.calibration_n} earlier folds' errors.` : `No 80% bands: only ${f.calibration_n} earlier ${f.calibration_n === 1 ? 'fold' : 'folds'}, and four are needed.`}`,
        why: grid.length > 1 ? `The setting with the lowest inner MAE, using only weeks before the cutoff, is chosen (first on ties). Candidates: ${grid.map(cfgText).join('; ')}.` : 'This model has one fixed setting, so nothing is tuned.',
        facts: [
          { label: 'Training weeks', value: String(f.train_weeks) }, { label: 'Chosen setting', value: cfgText(f.config) },
          { label: 'Inner origins (weeks)', value: f.inner_origins.length ? f.inner_origins.join(', ') : 'none' }, { label: 'Inner MAE per candidate', value: f.inner_mae.length ? f.inner_mae.map(n1).join(', ') : 'none' },
          { label: 'MAE', value: n1(f.metrics.mae) }, { label: 'WAPE', value: opt(f.metrics.wape_pct, (v) => `${n1(v)}%`) }, { label: 'Skill vs naive', value: skillText(f.metrics, bt.model) },
          { label: '80% coverage', value: coverageFact(f.metrics) }, { label: 'Calibration folds', value: String(f.calibration_n) }, ...scoped,
        ],
        raw: [fr, `folds[${i}].metrics = ${JSON.stringify(f.metrics)}`],
        provenance,
      }
      f.points.forEach((p) => {
        const err = p.predicted - p.actual, iv = p.interval
        const inside = iv ? p.actual >= iv.lower && p.actual <= iv.upper : null
        items[`week:${i}:${p.lead}`] = {
          id: `week:${i}:${p.lead}`, kind: `Week, ${NAMES[bt.model]}`, title: `Week of ${longDate(p.week_start)}`, value: `${p.actual.toLocaleString('en-US')} orders`,
          summary: `Predicted ${n1(p.predicted)} from the ${longDate(f.cutoff)} cutoff, ${p.lead} ${p.lead === 1 ? 'week' : 'weeks'} ahead, so the forecast was ${n1(Math.abs(err))} ${err > 0 ? 'above' : err < 0 ? 'below' : 'from'} the actual. ${iv ? `The actual fell ${inside ? 'inside' : 'outside'} the 80% band of ${n1(iv.lower)} to ${n1(iv.upper)}.` : 'No 80% band: fewer than four earlier folds to calibrate from.'} This describes the miss; it does not explain it.`,
          why: historical,
          facts: [
            { label: 'Actual orders', value: p.actual.toLocaleString('en-US') }, { label: 'Predicted', value: n1(p.predicted) }, { label: 'Error, predicted minus actual', value: `${err > 0 ? '+' : ''}${n1(err)}` },
            { label: '80% interval', value: iv ? `${n1(iv.lower)} to ${n1(iv.upper)}` : 'None yet' }, { label: 'Actual in band', value: inside === null ? 'No band' : inside ? 'Inside' : 'Outside' },
            { label: 'Fold and lead', value: `Fold ${i + 1}, lead ${p.lead} of 8` }, { label: 'Cutoff', value: f.cutoff }, ...scoped,
          ],
          raw: [fr, `folds[${i}].points[${p.lead - 1}] = ${JSON.stringify(p)}`],
          provenance,
        }
      })
    })
  }
  return { scope, items }
}
