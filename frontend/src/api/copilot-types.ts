// Mirrors the Copilot turn contract, POST /api/v1/copilot/turns in contracts/openapi.yaml (first published as
// docs/DP05A.openapi.json 0.2.0). These are types and a renderer contract only: no code in this app sends a Copilot
// request. See docs/COPILOT_WORKSPACE.md.
import type { DateRange } from './types'

export type CopilotMetric =
  | 'orders_placed' | 'delivered_orders' | 'merchandise_orders' | 'canceled_orders' | 'gmv_brl' | 'freight_brl'
  | 'aov_brl' | 'avg_delivery_hours' | 'avg_review_score' | 'on_time_rate_pct' | 'cancellation_rate_pct' | 'items_sold'

export type CopilotProvider =
  | { mode: 'deterministic'; grammar_revision: 'en-1'; status: 'not_applicable' }
  | { mode: 'ollama' | 'fixture'; model: string; revision: string; adapter_version: string; status: 'ok' | 'unused' | 'unavailable' | 'invalid' | 'timeout' }

export interface CopilotTimings { total: number; inference: number; validation: number; database: number }

export interface CopilotMeasure { metric: CopilotMetric; unit: 'orders' | 'BRL' | 'hours' | 'score' | 'percent' | 'items'; numerator?: string; denominator?: string }

/** Cells follow `columns`: dates and decimals are strings, counts integers, an unavailable ratio is null. */
export interface CopilotTable {
  measure: CopilotMeasure
  columns: { name: string; type: 'date' | 'integer' | 'decimal' | 'nullable_decimal' | 'exact_decimal' | 'text' }[]
  rows: (string | number | null)[][]
}

export interface CopilotEvidence {
  catalog: 'gold-1'; policy: 'guard-1'
  template: 'total' | 'day' | 'week' | 'month' | 'rank_gmv' | 'rank_items'
  checks: string[]
  view: 'gold.v_daily_kpis' | 'gold.v_daily_category_sales'
  sql: string
  bindings: (string | number)[]
}

export type CopilotVisualization = { kind: 'card'; value: 'value' } | { kind: 'line'; x: 'start_date'; y: 'value' } | { kind: 'bar'; x: 'category_code'; y: 'value' } | { kind: 'none' }

export interface CopilotResult {
  shape: 'total' | 'series' | 'rank'
  evidence: CopilotEvidence
  returned_rows: number
  truncated: boolean
  /** Rankings only: eligible categories before the limit. */
  available_rows?: number
  table: CopilotTable
  visualization: CopilotVisualization
}

interface Turn { request_id: string; provider: CopilotProvider; timings_ms: CopilotTimings }

export interface CopilotAnswered extends Turn {
  status: 'answered'
  dataset: { dataset_version: string; source: 'olist' | 'synthetic'; currency: 'BRL'; published_at: string; coverage: DateRange }
  range: DateRange
  answer: string
  /** The one table cell the answer states, zero-based. Null when there is no row to cite. */
  citation: { row: number; column: 'value' } | null
  warning: 'HISTORICAL_INCOMPLETE_FOLLOW_UP'
  result: CopilotResult
}
export interface CopilotClarification extends Turn {
  status: 'clarification_required'
  reason: 'METRIC' | 'DATES' | 'GRAIN' | 'TOP_N' | 'TOO_MANY_BUCKETS' | 'INTENT_UNCERTAIN'
  message: string
  suggestions: string[]
}
export interface CopilotRejected extends Turn { status: 'rejected'; reason: 'UNSUPPORTED' | 'UNSAFE'; message: string }
export type CopilotResponse = CopilotAnswered | CopilotClarification | CopilotRejected

/** Request body of the turn. No SQL, plan, mode, confirmation or provider field exists, by contract. */
export interface CopilotTurnRequest { question: string; expected_dataset_version: string; range: DateRange }

export type CopilotErrorCode =
  | 'ORIGIN_DENIED' | 'DATASET_CHANGED' | 'REQUEST_LIMIT' | 'UNSUPPORTED_MEDIA' | 'VALIDATION_ERROR' | 'BUSY'
  | 'INTERNAL_ERROR' | 'PROVIDER_INVALID' | 'PROVIDER_UNAVAILABLE' | 'DATA_UNAVAILABLE' | 'RESULT_LIMIT' | 'PROVIDER_TIMEOUT' | 'TURN_TIMEOUT'

/** The contract's error envelope `{ error: { request_id, code, message }, provider }`, as one object. */
export class CopilotError extends Error {
  constructor(public status: number, public code: CopilotErrorCode, message: string, public requestId?: string) { super(message) }
}

/** A fixture has no recording for the question. A local outcome, not a contract status: nothing was asked of any server. */
export class FixtureMiss extends Error {}

/**
 * Where a turn goes. `origin: 'fixture'` replays recorded responses in this browser and sends nothing.
 * `'live'` is reserved for an approved transport that does not exist; no implementation of it is in this app.
 */
export interface CopilotApi {
  origin: 'fixture' | 'live'
  ask(turn: CopilotTurnRequest, signal?: AbortSignal): Promise<CopilotResponse>
}
