// Mirrors the frozen Forecasting Lab contract (contracts/openapi.yaml at 5b9ac89, DP-04B V2). Historical evaluation only.
export const LAB_MODELS = ['naive', 'mean4', 'ses', 'holt', 'arima', 'xgboost', 'lightgbm'] as const
export type LabModel = (typeof LAB_MODELS)[number]
export const LAB_SPLITS = ['validation', 'exploratory_tail'] as const
export type LabSplit = (typeof LAB_SPLITS)[number]
export type LabWarning = 'historical_only' | 'known_tail' | 'few_calibration_folds' | 'coverage_shift' | 'undercoverage'

export interface LabIdentity {
  run_id: string
  dataset_version: string
  revision_sha256: string
  benchmark: 'DP-04B V2'
  source: 'olist' | 'synthetic'
  usage: 'historical_evaluation_only'
  horizon_weeks: 8
  selected: LabModel
  warnings: LabWarning[]
}
export interface LabManifest { protocol_commit: string; settings: Record<string, unknown>; python: string; machine: string; packages: Record<string, string> }
export interface LabMetrics {
  n: number; mae: number; rmse: number
  wape_pct: number | null; skill: number | null
  interval_n: number; coverage: number | null; mean_width: number | null
}
export interface LabTiming { tuning_ms: number; fit_ms: number; inference_ms: number }
export type LabPhase = 'initial_training' | 'validation' | 'exploratory_tail'
export interface LabWeek { week_start: string; orders_placed: number; active_days: number; phase: LabPhase }
export interface LabBlock { start: string; orders: number; active_days: number; zero_weeks: number; change_pct: number | null }
export interface LabDiagnostics { coverage_start: string; coverage_end: string; leading_orders: number; trailing_orders: number; zero_weeks: number; blocks: LabBlock[] }
export interface LabModelResult { model: LabModel; pooled: LabMetrics; by_lead: LabMetrics[]; timing_totals_ms: LabTiming }
export interface LabSplitResult { start_date: string; end_date: string; fold_count: number; models: LabModelResult[] }
export interface LabSensitivity { omitted: string; winner: LabModel; mae: Record<LabModel, number> }
export interface LabComparison {
  identity: LabIdentity; manifest: LabManifest; weekly_actuals: LabWeek[]; diagnostics: LabDiagnostics
  validation: LabSplitResult; exploratory_tail: LabSplitResult; sensitivity_only: LabSensitivity[]
}
export type LabConfig = Record<string, unknown>
export interface LabInterval { target: 0.8; lower: number; upper: number }
export interface LabPoint { week_start: string; lead: number; actual: number; predicted: number; interval: LabInterval | null }
export interface LabFold {
  cutoff: string; train_weeks: number; config: LabConfig; inner_origins: number[]; inner_mae: number[]
  metrics: LabMetrics; timing: LabTiming; calibration_n: number; points: LabPoint[]
}
export interface LabBacktest { identity: LabIdentity; model: LabModel; split: LabSplit; folds: LabFold[] }

/** Raw client (HTTP or synthetic mock). Responses are unchecked. */
export interface LabTransport {
  getComparison(signal?: AbortSignal): Promise<unknown>
  getBacktest(runId: string, model: LabModel, split: LabSplit, signal?: AbortSignal): Promise<unknown>
}
/** What the app uses: every response is validated, and a backtest is bound to the comparison it must belong to. */
export interface LabApi {
  getComparison(signal?: AbortSignal): Promise<LabComparison>
  getBacktest(cmp: LabComparison, model: LabModel, split: LabSplit, signal?: AbortSignal): Promise<LabBacktest>
}
