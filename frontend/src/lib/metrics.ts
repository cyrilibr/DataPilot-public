import type { Kpis } from '../api/types'
import { formatBRL, formatBRLCompact, formatBRLWhole, formatDuration, formatHours, formatInt, formatPct, formatScore } from './format'

/** The seven headline metrics. Definitions restate docs/METRICS.md without changing their meaning. */
export type MetricKey = 'gmv_brl' | 'orders_placed' | 'aov_brl' | 'cancellation_rate_pct' | 'on_time_rate_pct' | 'avg_delivery_hours' | 'avg_review_score'

export interface Metric {
  key: MetricKey
  label: string
  /** Short form for chart titles and the command menu. */
  short: string
  definition: string
  /** Large figure, readable form. `exact` is the unrounded figure where the two differ. */
  value: (m: Kpis) => string
  exact?: (m: Kpis) => string | undefined
  note: (m: Kpis) => string
  /** The inputs that produce the figure, for the evidence panel. */
  inputs: (m: Kpis) => { label: string; value: string }[]
  /** Plotted value of one bucket; null leaves a gap. */
  series: (m: Kpis) => number | null
  axis: (v: number) => string
  /** Bars for counts, an area for money, a line for rates and averages (no zero-baseline fill implied). */
  mark: 'bar' | 'area' | 'line'
  /** Totals add across buckets; rates and averages do not. */
  additive: boolean
}

const n = (v: string | null) => (v === null ? null : Number(v))

export const METRICS: Metric[] = [
  {
    key: 'gmv_brl', label: 'Delivered merchandise GMV', short: 'Merchandise GMV',
    definition: 'Sum of line price for delivered orders. Freight and payments are excluded. Costs, taxes, commissions, returns, refunds and seller payouts are not in the data, so GMV is not revenue or profit.',
    value: (m) => formatBRLWhole(m.gmv_brl), exact: (m) => (m.gmv_brl === null ? undefined : formatBRL(m.gmv_brl)),
    note: (m) => `${m.gmv_brl === null ? '' : `Exactly ${formatBRL(m.gmv_brl)}, plus `}${formatBRL(m.freight_brl)} freight on the same orders`,
    inputs: (m) => [{ label: 'Delivered orders', value: formatInt(m.delivered_orders) }, { label: 'Freight on the same items', value: formatBRL(m.freight_brl) }],
    series: (m) => n(m.gmv_brl), axis: formatBRLCompact, mark: 'area', additive: true,
  },
  {
    key: 'orders_placed', label: 'Orders placed', short: 'Orders placed',
    definition: 'Count of all distinct purchase orders in the cohort, including orders later canceled or unavailable.',
    value: (m) => formatInt(m.orders_placed), note: (m) => `${formatInt(m.delivered_orders)} delivered`,
    inputs: (m) => [{ label: 'Delivered orders', value: formatInt(m.delivered_orders) }, { label: 'Canceled orders', value: formatInt(m.canceled_orders) }],
    series: (m) => m.orders_placed, axis: formatInt, mark: 'bar', additive: true,
  },
  {
    key: 'aov_brl', label: 'Average order value', short: 'Average order value',
    definition: 'Delivered merchandise GMV divided by delivered orders with at least one valid item.',
    value: (m) => formatBRL(m.aov_brl), note: (m) => `${formatInt(m.merchandise_orders)} delivered orders with items`,
    inputs: (m) => [{ label: 'Numerator: merchandise GMV', value: formatBRL(m.gmv_brl) }, { label: 'Denominator: delivered orders with items', value: formatInt(m.merchandise_orders) }],
    series: (m) => n(m.aov_brl), axis: formatBRLCompact, mark: 'line', additive: false,
  },
  {
    key: 'cancellation_rate_pct', label: 'Cancellation rate', short: 'Cancellation rate',
    definition: '100 × canceled orders ÷ orders placed. Only the status canceled counts. Unavailable orders are tracked separately.',
    value: (m) => formatPct(m.cancellation_rate_pct), note: (m) => `${formatInt(m.canceled_orders)} of ${formatInt(m.orders_placed)} orders`,
    inputs: (m) => [{ label: 'Numerator: canceled orders', value: formatInt(m.canceled_orders) }, { label: 'Denominator: orders placed', value: formatInt(m.orders_placed) }],
    series: (m) => n(m.cancellation_rate_pct), axis: (v) => `${v}%`, mark: 'line', additive: false,
  },
  {
    key: 'on_time_rate_pct', label: 'On-time delivery', short: 'On-time delivery',
    definition: 'Of delivered orders with an actual delivery on or after purchase and an estimated date on or after the purchase date, the share delivered on or before the estimated date. Calendar dates are compared.',
    value: (m) => formatPct(m.on_time_rate_pct), note: (m) => `${formatInt(m.on_time_orders)} of ${formatInt(m.on_time_eligible_orders)} eligible`,
    inputs: (m) => [{ label: 'Numerator: on-time orders', value: formatInt(m.on_time_orders) }, { label: 'Denominator: eligible orders', value: formatInt(m.on_time_eligible_orders) }],
    series: (m) => n(m.on_time_rate_pct), axis: (v) => `${v}%`, mark: 'line', additive: false,
  },
  {
    key: 'avg_delivery_hours', label: 'Average delivery time', short: 'Average delivery time',
    definition: 'Delivered orders whose actual customer delivery is on or after purchase. Total elapsed wall-clock hours divided by the number of those orders.',
    value: (m) => formatDuration(m.avg_delivery_hours), exact: (m) => (m.avg_delivery_hours === null ? undefined : formatHours(m.avg_delivery_hours)),
    note: (m) => `${m.avg_delivery_hours === null ? '' : `${formatHours(m.avg_delivery_hours)} over `}${formatInt(m.delivery_time_orders)} orders measured`,
    inputs: (m) => [{ label: 'Exact mean', value: formatHours(m.avg_delivery_hours) }, { label: 'Denominator: orders measured', value: formatInt(m.delivery_time_orders) }],
    series: (m) => n(m.avg_delivery_hours), axis: (v) => `${v} h`, mark: 'line', additive: false,
  },
  {
    key: 'avg_review_score', label: 'Average review score', short: 'Average review score',
    definition: 'Delivered orders with a selected valid answered review. The mean of one 1–5 score per reviewed order.',
    value: (m) => formatScore(m.avg_review_score), note: (m) => `${formatInt(m.reviewed_orders)} reviewed orders`,
    inputs: (m) => [{ label: 'Denominator: reviewed orders', value: formatInt(m.reviewed_orders) }],
    series: (m) => n(m.avg_review_score), axis: (v) => String(v), mark: 'line', additive: false,
  },
]

export const metric = (key: MetricKey) => METRICS.find((m) => m.key === key)!
