import type { CopilotError, CopilotMeasure, CopilotMetric, CopilotResponse } from '../api/copilot-types'
import { formatBRL, formatHours, formatInt, formatPct, formatScore, UNAVAILABLE } from './format'
import type { StateKind } from '../components/ui'

/** Metric catalog `gold-1`, restated from docs/DP05A_COPILOT.md on `feat/backend` without changing its meaning. */
export const CATALOG: Record<CopilotMetric, { name: string; definition: string }> = {
  orders_placed: { name: 'Orders placed', definition: 'All distinct purchase orders in the cohort, including canceled and unavailable ones.' },
  delivered_orders: { name: 'Delivered orders', definition: 'Orders whose snapshot status is delivered, even when they have no items.' },
  merchandise_orders: { name: 'Merchandise orders', definition: 'Delivered orders with at least one valid item.' },
  canceled_orders: { name: 'Canceled orders', definition: 'Orders whose status is canceled.' },
  gmv_brl: { name: 'Delivered merchandise GMV', definition: 'Sum of delivered item prices. Freight and payments are excluded. It is not revenue or profit.' },
  freight_brl: { name: 'Freight', definition: 'Sum of freight on delivered items, reported apart from GMV.' },
  aov_brl: { name: 'Average order value', definition: 'GMV divided by merchandise orders.' },
  cancellation_rate_pct: { name: 'Cancellation rate', definition: '100 × canceled orders ÷ orders placed.' },
  avg_delivery_hours: { name: 'Average delivery time', definition: 'Elapsed delivery seconds ÷ (3600 × delivered orders whose delivery is on or after purchase).' },
  on_time_rate_pct: { name: 'On-time rate', definition: '100 × on-time orders ÷ on-time eligible orders. Eligible means delivered with an estimate on or after the purchase date.' },
  avg_review_score: { name: 'Average review score', definition: 'Sum of one valid 1–5 score per reviewed delivered order ÷ reviewed orders.' },
  items_sold: { name: 'Items sold', definition: 'Delivered item rows, counted per category. A category ranking measure only.' },
}

/** Components behind a ratio. Names as the contract states them. */
export const COMPONENT: Record<string, string> = {
  gmv_brl: 'GMV', merchandise_orders: 'merchandise orders', delivery_seconds: 'delivery seconds', delivery_time_orders: 'orders with a delivery time',
  review_score_sum: 'review score points', reviewed_orders: 'reviewed orders', on_time_orders: 'on-time orders', on_time_eligible_orders: 'on-time eligible orders',
  canceled_orders: 'canceled orders', orders_placed: 'orders placed',
}

export const COLUMN_LABEL: Record<string, string> = {
  start_date: 'From', end_date: 'To, excluded', numerator: 'Numerator', eligible_orders: 'Eligible orders', category_code: 'Code', category_label: 'Category',
}

/** A figure in the measure's unit. A null ratio is unavailable, never zero. */
export function formatCell(m: CopilotMeasure, v: string | number | null): string {
  if (v === null) return UNAVAILABLE
  switch (m.unit) {
    case 'BRL': return formatBRL(String(v))
    case 'hours': return formatHours(String(v))
    case 'score': return formatScore(String(v))
    case 'percent': return formatPct(String(v))
    default: return formatInt(Number(v))
  }
}

/**
 * Supported question forms, each copied from a case the backend's offline protocol (docs/DP05A_EVALUATION.md, Q01 to Q16)
 * expects to answer. They are evidence from documentation: none was run against a live Copilot.
 */
export const SUGGESTIONS = [
  { group: 'One figure', questions: ['Show GMV', 'What was AOV?', 'How many orders were placed?', 'Show cancellation rate'] },
  { group: 'Over time', questions: ['Show GMV by day', 'Show cancellation rate by week', 'Show orders placed by month'] },
  { group: 'Category ranking', questions: ['Top 2 categories by GMV', 'Top 3 categories by items sold'] },
] as const

export const UNSUPPORTED = ['Net revenue or profit', 'refunds and payments', 'repeat buyers', 'geography', 'identifiers', 'review text', 'category AOV', 'predictions', 'live operational status']

export const CLARIFY_REASON: Record<string, string> = {
  METRIC: 'which metric', DATES: 'which dates', GRAIN: 'which time grain', TOP_N: 'how many categories', TOO_MANY_BUCKETS: 'a shorter range or a coarser grain', INTENT_UNCERTAIN: 'what was meant',
}

/** Rows of a ranking or series whose value ties with the row before it. Ties keep the reported order and name no winner. */
export const hasTie = (rows: (string | number | null)[][], col: number) => rows.some((r, i) => i > 0 && r[col] !== null && r[col] === rows[i - 1][col])

/** What each contract error means to a user, and whether trying the same question again can help. */
export function describeError(e: CopilotError): { kind: StateKind; title: string; message: string; retry: boolean; reload?: boolean } {
  const retry = (title: string, message: string, kind: StateKind = 'error') => ({ kind, title, message, retry: true })
  switch (e.code) {
    case 'DATASET_CHANGED': return { kind: 'error', title: 'The published dataset changed', message: 'This question was asked on an earlier version. Reload the dataset, then ask again. Nothing is re-run automatically.', retry: false, reload: true }
    case 'RESULT_LIMIT': return { kind: 'unavailable', title: 'The result was too large', message: 'Narrow the question or the interval. Asking again returns the same.', retry: false }
    case 'REQUEST_LIMIT': return { kind: 'error', title: 'The question is too long', message: 'Shorten the question and ask again.', retry: false }
    case 'ORIGIN_DENIED': return { kind: 'error', title: 'This page is not allowed to ask', message: 'The Copilot refused this browser origin. That is a setup problem, not something retrying fixes.', retry: false }
    case 'VALIDATION_ERROR': case 'UNSUPPORTED_MEDIA': return { kind: 'error', title: 'The question could not be accepted', message: e.message, retry: false }
    case 'PROVIDER_UNAVAILABLE': case 'DATA_UNAVAILABLE': return retry('The Copilot is unavailable', `${e.message} This is usually temporary.`, 'unavailable')
    case 'BUSY': return retry('The Copilot is busy', 'Another question is being answered. Try again in a moment.')
    case 'PROVIDER_TIMEOUT': case 'TURN_TIMEOUT': return retry('The question timed out', 'No answer was produced in time. Nothing was recorded.')
    default: return retry('Something went wrong', e.message)
  }
}

/** Short word for a response in the history. */
export const outcomeWord = (r: CopilotResponse) => r.status === 'answered' ? 'Answered' : r.status === 'clarification_required' ? 'Needs clarification' : r.reason === 'UNSAFE' ? 'Refused' : 'Not supported'
