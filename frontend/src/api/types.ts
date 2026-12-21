// Mirrors contracts/openapi.yaml (v1). Money and ratios are two-place decimal strings.
export type Decimal = string
export type Grain = 'day' | 'week' | 'month'
export interface DateRange { start_date: string; end_date: string }
export interface Dataset {
  dataset_version: string
  source: 'olist' | 'synthetic'
  published_at: string
  currency: 'BRL'
  coverage: DateRange
  default_range: DateRange
}
export interface Kpis {
  orders_placed: number
  delivered_orders: number
  merchandise_orders: number
  gmv_brl: Decimal
  freight_brl: Decimal
  aov_brl: Decimal | null
  canceled_orders: number
  cancellation_rate_pct: Decimal | null
  delivery_time_orders: number
  avg_delivery_hours: Decimal | null
  on_time_eligible_orders: number
  on_time_orders: number
  on_time_rate_pct: Decimal | null
  reviewed_orders: number
  avg_review_score: Decimal | null
}
export interface Summary extends DateRange { dataset_version: string; metrics: Kpis }
export interface Bucket extends DateRange { metrics: Kpis }
export interface Timeseries extends DateRange { dataset_version: string; grain: Grain; buckets: Bucket[] }
export interface Category { category_code: string; category_label: string; items_sold: number; gmv_brl: Decimal }
export interface Categories extends DateRange {
  dataset_version: string
  page: number
  page_size: number
  total_items: number
  items: Category[]
}
export type ErrorCode = 'VALIDATION_ERROR' | 'INTERNAL_ERROR' | 'DATA_UNAVAILABLE' | 'NOT_FOUND' | 'METHOD_NOT_ALLOWED'

export interface AnalyticsApi {
  getDataset(signal?: AbortSignal): Promise<Dataset>
  getSummary(r: DateRange, signal?: AbortSignal): Promise<Summary>
  getTimeseries(r: DateRange, grain: Grain, signal?: AbortSignal): Promise<Timeseries>
  getCategories(r: DateRange, page: number, pageSize: number, signal?: AbortSignal): Promise<Categories>
}
