// Copilot fixtures. Nothing here is a live answer, and nothing here is reachable in `real` mode.
//
// CONTRACT_EXAMPLES are copied verbatim from the POST /api/v1/copilot/turns response examples (docs/DP05A.openapi.json, now
// contracts/openapi.yaml); frontend CI fails if they drift from the contract (src/api/contract-parity.test.ts).
// ILLUSTRATIVE_* are constructed for this app: their figures come from the backend evaluation protocol (DP05A_EVALUATION.md,
// cases Q13 and Q15, dataset `synthetic-s1`), their SQL from the backend's closed registry (backend/copilot_sql.py).
// Every response is typed against the contract so a drift fails `tsc`.
import { FixtureMiss, type CopilotAnswered, type CopilotApi, type CopilotClarification, type CopilotRejected, type CopilotResponse } from '../api/copilot-types'

const ID = '0123456789abcdef0123456789abcdef'
const deterministic = { mode: 'deterministic', grammar_revision: 'en-1', status: 'not_applicable' } as const
const zero = { total: 0, inference: 0, validation: 0, database: 0 }

const KPI_SQL = 'SELECT pg_catalog.min(purchase_date) AS first_day, pg_catalog.max(purchase_date) AS last_day, pg_catalog.count(purchase_date) AS days, pg_catalog.sum(orders_placed) AS orders_placed, pg_catalog.sum(delivered_orders) AS delivered_orders, pg_catalog.sum(merchandise_orders) AS merchandise_orders, pg_catalog.sum(gmv_brl) AS gmv_brl, pg_catalog.sum(freight_brl) AS freight_brl, pg_catalog.sum(canceled_orders) AS canceled_orders, pg_catalog.sum(delivery_time_orders) AS delivery_time_orders, pg_catalog.sum(delivery_seconds) AS delivery_seconds, pg_catalog.sum(on_time_eligible_orders) AS on_time_eligible_orders, pg_catalog.sum(on_time_orders) AS on_time_orders, pg_catalog.sum(reviewed_orders) AS reviewed_orders, pg_catalog.sum(review_score_sum) AS review_score_sum FROM gold.v_daily_kpis WHERE purchase_date >= $1 AND purchase_date < $2'
const DAY_SQL = `${KPI_SQL} GROUP BY pg_catalog.date_trunc('day'::pg_catalog.text, purchase_date::pg_catalog.timestamp) ORDER BY pg_catalog.min(purchase_date) ASC LIMIT 100`
const RANK_GMV_SQL = 'SELECT category_code, pg_catalog.min(category_label COLLATE pg_catalog."C") AS label_min, pg_catalog.max(category_label COLLATE pg_catalog."C") AS label_max, pg_catalog.sum(gmv_brl) AS value FROM gold.v_daily_category_sales WHERE purchase_date >= $1 AND purchase_date < $2 GROUP BY category_code ORDER BY pg_catalog.sum(gmv_brl) DESC, category_code COLLATE pg_catalog."C" ASC LIMIT $3'

const aovColumns = [{ name: 'start_date', type: 'date' }, { name: 'end_date', type: 'date' }, { name: 'value', type: 'nullable_decimal' }, { name: 'numerator', type: 'exact_decimal' }, { name: 'eligible_orders', type: 'integer' }] as const
const aov = { metric: 'aov_brl', unit: 'BRL', numerator: 'gmv_brl', denominator: 'merchandise_orders' } as const

const answeredAov = {
  request_id: ID, provider: deterministic, timings_ms: zero, status: 'answered',
  dataset: { dataset_version: 'synthetic-demo-1', source: 'synthetic', published_at: '2026-01-01T00:00:00Z', currency: 'BRL', coverage: { start_date: '2018-01-08', end_date: '2018-01-09' } },
  range: { start_date: '2018-01-08', end_date: '2018-01-09' },
  answer: 'Average delivered merchandise value was BRL 100.00 for 1 eligible order.',
  citation: { row: 0, column: 'value' }, warning: 'HISTORICAL_INCOMPLETE_FOLLOW_UP',
  result: {
    shape: 'total',
    evidence: { catalog: 'gold-1', policy: 'guard-1', template: 'total', checks: ['meta'], view: 'gold.v_daily_kpis', sql: `${KPI_SQL} LIMIT 1`, bindings: ['2018-01-08', '2018-01-09'] },
    returned_rows: 1, truncated: false,
    table: { measure: aov, columns: [...aovColumns], rows: [['2018-01-08', '2018-01-09', '100.00', '100.00', 1]] },
    visualization: { kind: 'card', value: 'value' },
  },
} satisfies CopilotAnswered

/** A served response where the ratio is null: no order was eligible, so the value is unavailable, not zero. Its provider is the fixture adapter. */
const emptyEligibility = {
  request_id: ID, provider: { mode: 'fixture', model: 'replay', revision: 'demo-1', adapter_version: '1', status: 'ok' }, timings_ms: zero, status: 'answered',
  dataset: { dataset_version: 'synthetic-s1', source: 'synthetic', published_at: '2026-01-01T00:00:00Z', currency: 'BRL', coverage: { start_date: '2018-01-07', end_date: '2018-01-10' } },
  range: { start_date: '2018-01-09', end_date: '2018-01-10' },
  answer: 'Average delivered merchandise value is unavailable for this day because no orders were eligible.',
  citation: { row: 0, column: 'value' }, warning: 'HISTORICAL_INCOMPLETE_FOLLOW_UP',
  result: {
    shape: 'series',
    evidence: { catalog: 'gold-1', policy: 'guard-1', template: 'day', checks: ['meta'], view: 'gold.v_daily_kpis', sql: DAY_SQL, bindings: ['2018-01-09', '2018-01-10'] },
    returned_rows: 1, truncated: false,
    table: { measure: aov, columns: [...aovColumns], rows: [['2018-01-09', '2018-01-10', null, '0.00', 0]] },
    visualization: { kind: 'none' },
  },
} satisfies CopilotAnswered

const clarification = {
  request_id: ID, provider: deterministic, timings_ms: zero, status: 'clarification_required',
  reason: 'METRIC', message: 'Which sales metric do you mean?', suggestions: ['Show GMV', 'Show orders placed'],
} satisfies CopilotClarification

const rejected = {
  request_id: ID, provider: deterministic, timings_ms: zero, status: 'rejected',
  reason: 'UNSUPPORTED', message: 'Profit requires cost data outside the reporting views.',
} satisfies CopilotRejected

const s1 = { dataset_version: 'synthetic-s1', source: 'synthetic', published_at: '2026-01-01T00:00:00Z', currency: 'BRL', coverage: { start_date: '2018-01-07', end_date: '2018-01-10' } } as const
const gmv = { metric: 'gmv_brl', unit: 'BRL' } as const
const dateCols = [{ name: 'start_date', type: 'date' }, { name: 'end_date', type: 'date' }, { name: 'value', type: 'decimal' }] as const

/** Evaluation Q13: GMV by day over [2018-01-07, 2018-01-10) is 100.00, 60.00, 0.00. A zero-valued bucket stays visible. */
const ILLUSTRATIVE_SERIES = {
  request_id: 'a0000000000000000000000000000001', provider: deterministic, timings_ms: zero, status: 'answered',
  dataset: s1, range: { start_date: '2018-01-07', end_date: '2018-01-10' },
  answer: 'Delivered merchandise GMV was BRL 100.00 in the first bucket, 2018-01-07 to 2018-01-08.',
  citation: { row: 0, column: 'value' }, warning: 'HISTORICAL_INCOMPLETE_FOLLOW_UP',
  result: {
    shape: 'series',
    evidence: { catalog: 'gold-1', policy: 'guard-1', template: 'day', checks: ['meta'], view: 'gold.v_daily_kpis', sql: DAY_SQL, bindings: ['2018-01-07', '2018-01-10'] },
    returned_rows: 3, truncated: false,
    table: { measure: gmv, columns: [...dateCols], rows: [['2018-01-07', '2018-01-08', '100.00'], ['2018-01-08', '2018-01-09', '60.00'], ['2018-01-09', '2018-01-10', '0.00']] },
    visualization: { kind: 'line', x: 'start_date', y: 'value' },
  },
} satisfies CopilotAnswered

/** Evaluation Q15: two categories tie at 70.00, a third is cut by the limit, so the ranking is truncated with 3 available. */
const ILLUSTRATIVE_RANK = {
  request_id: 'a0000000000000000000000000000002', provider: deterministic, timings_ms: zero, status: 'answered',
  dataset: s1, range: { start_date: '2018-01-07', end_date: '2018-01-10' },
  answer: 'The first reported category is Category A with BRL 70.00 of delivered merchandise GMV. The next row has the same value.',
  citation: { row: 0, column: 'value' }, warning: 'HISTORICAL_INCOMPLETE_FOLLOW_UP',
  result: {
    shape: 'rank',
    evidence: { catalog: 'gold-1', policy: 'guard-1', template: 'rank_gmv', checks: ['meta', 'days', 'codes'], view: 'gold.v_daily_category_sales', sql: RANK_GMV_SQL, bindings: ['2018-01-07', '2018-01-10', 2] },
    returned_rows: 2, truncated: true, available_rows: 3,
    table: { measure: gmv, columns: [{ name: 'category_code', type: 'text' }, { name: 'category_label', type: 'text' }, { name: 'value', type: 'decimal' }], rows: [['a', 'Category A', '70.00'], ['b', 'Category B', '70.00']] },
    visualization: { kind: 'bar', x: 'category_code', y: 'value' },
  },
} satisfies CopilotAnswered

export const CONTRACT_EXAMPLES = { answeredAov, emptyEligibility, clarification, rejected } as const
export const ILLUSTRATIVE = { series: ILLUSTRATIVE_SERIES, rank: ILLUSTRATIVE_RANK } as const

/** Question to recorded response. Matching mirrors only the grammar's normalisation (case, whitespace, final question mark). */
export const RECORDED: { question: string; response: CopilotResponse; origin: string }[] = [
  { question: 'What was AOV?', response: answeredAov, origin: 'Contract example' },
  { question: 'Show AOV by day', response: emptyEligibility, origin: 'Contract example' },
  { question: 'Show GMV by day', response: ILLUSTRATIVE_SERIES, origin: 'Illustrative, from evaluation case Q13' },
  { question: 'Top 2 categories by GMV', response: ILLUSTRATIVE_RANK, origin: 'Illustrative, from evaluation case Q15' },
  { question: 'Sales', response: clarification, origin: 'Contract example' },
  { question: 'What was profit?', response: rejected, origin: 'Contract example' },
]

export const normalize = (q: string) => q.trim().replace(/\s+/g, ' ').replace(/\?$/, '').toLowerCase()

const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'))
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')) })
  })

export function createFixtureCopilotApi(opts: { latency?: number } = {}): CopilotApi {
  return {
    origin: 'fixture',
    async ask(turn, signal) {
      await wait(opts.latency ?? 450, signal)
      const hit = RECORDED.find((r) => normalize(r.question) === normalize(turn.question))
      if (!hit) throw new FixtureMiss()
      return hit.response
    },
  }
}

/** Where a recorded response came from, for its evidence. Unknown objects are not recorded. */
export const originOf = (r: CopilotResponse) => RECORDED.find((x) => x.response === r)?.origin
