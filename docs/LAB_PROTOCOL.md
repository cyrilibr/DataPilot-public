# Benchmark V2 frozen design

Freeze before running comparisons. [Machine settings](../lab/protocol.json) and this file define the experiment. V1 and its decision remain as recorded in [DP-04](FORECASTING.md). V1 outcomes were already known when V2 was designed. No fresh test set exists. Results are historical research only.

## Estimand and chronology

Use V1's validated Gold calendar and all-status purchase counts. Require the original Olist window, 110 interior Monday weeks from 2016-09-05. Exclude only the same two boundary weeks. Keep zeros, spikes and breaks. The last eight weeks from 2018-08-20 are exploratory only. Never use them for selection, tuning, intervals or a subsequent refit. Use identical expanding prefixes of 30, 38, …, 94 weeks and nine disjoint eight-week evaluation blocks. Predict each entire block at its start. Select by pooled weekly MAE over these 72 weeks, ties in candidate order. Freeze selection before scoring the known tail.

For each tunable model and outer origin, score the grid on up to three most recent disjoint eight-week inner blocks ending at the cutoff, each with at least 14 earlier weeks. Use chronological expanding fits and lowest pooled inner MAE, breaking ties in grid order. The first 30-week fold therefore has two small inner blocks. Refit on its full training prefix. Repeat this rule on the 102 development weeks for exploratory predictions. No scaling, future observations or cross-fold fitted state. Fail the comparison on any missing candidate, invalid prediction or failed fit. A constant training prefix uses its constant forecast for every model.

## Candidates

- Persistence and trailing four-week mean reproduce the V1 anchors. Simple exponential smoothing tests adaptive level. Damped Holt tests a short trend without extrapolating a constant slope. Use the standard additive recursions with initial level equal to the first observation, zero initial trend, and the fixed small grids. See [Forecasting: Principles and Practice](https://otexts.com/fpp3/exponential-smoothing.html).
- Fit ARIMA(1,1,0) without drift by state-space maximum likelihood to test short memory in changes. No order search. Even 94 training weeks provide fewer than two annual cycles. Exclude annual SARIMA and Prophet. Within-week effects disappear on a weekly grid, annual Fourier terms and changepoints have weak support, and no verified event covariates are available. See [weekly seasonality](https://otexts.com/fpp3/weekly.html) and [Prophet seasonality](https://meta.github.io/prophet/docs/seasonality,_holiday_effects,_and_regressors.html).
- XGBoost and LightGBM test nonlinear corrections to persistence. Train one squared-error regressor per fit using only the preceding four counts to predict the next difference. Feed predictions back recursively. Use shallow CPU trees, full samples and features, fixed seed and one thread. LightGBM uses four leaves. Tune only boosting rounds. The earliest outer training matrix has 26 rows. Treat differences between engines cautiously. Leave V1's KNN in V1 to limit model search.
- Clip negative predictions to zero before recursion and scoring. No integer rounding.

## Evidence and uncertainty

Report MAE, RMSE, WAPE in percent and skill (1 minus MAE divided by matched naive MAE) by fold, pooled and by lead. Undefined ratios are null. Report tuning, final fit and eight-step inference wall times separately. Timing is excluded from deterministic comparisons.

Construct exploratory marginal 80% bands separately per model and lead from earlier outer absolute errors only. After four completed folds, take the indicated one-based order statistic in the settings and truncate the lower bound at zero. Record sample size, realized coverage and mean width on eligible forecasts. Keep the known tail separate. With only four to eight earlier errors per lead during validation, serial dependence and changing levels, no coverage guarantee is justified.

Describe volume, active days, zero weeks and changes between adjacent eight-week blocks, including the edges. Diagnose the known tail separately. Sensitivity analysis omits each outer block from aggregate scoring in turn without changing training, primary scores or model choice. No retrospective trimming or retuning.
