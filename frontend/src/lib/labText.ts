import type { LabModel, LabWarning } from '../api/lab-types'

export const NAMES: Record<LabModel, string> = { naive: 'Naive', mean4: 'Mean of 4 weeks', ses: 'Simple exp. smoothing', holt: 'Damped Holt', arima: 'ARIMA(1,1,0)', xgboost: 'XGBoost', lightgbm: 'LightGBM' }
export const WARNINGS: Record<LabWarning, string> = {
  historical_only: 'Historical evaluation only. These are backtests on past weeks, not forecasts of future orders.',
  known_tail: 'The exploratory tail is a known, already observed period. It is not independent evidence and never selects a model.',
  few_calibration_folds: 'Only a few calibration folds exist, so interval coverage is a small, dependent sample and no guarantee.',
  coverage_shift: 'Recorded dataset coverage and order volume shift across this history, most visibly in the final weeks. Errors measured on earlier weeks may not carry over to them.',
  undercoverage: 'Empirical coverage of the 80% intervals fell below the 80% target in this release.',
}
/** The same limitations in a few words, for the always-visible notice line. The full sentences sit one click below. */
export const WARNING_SHORT: Record<LabWarning, string> = {
  historical_only: 'Past weeks only, not a forecast',
  known_tail: 'Known tail never selects a model',
  few_calibration_folds: 'Few calibration folds',
  coverage_shift: 'Coverage and volume shift',
  undercoverage: '80% intervals undercovered',
}
