# DP-04B · Forecasting Lab

**Decision.** LightGBM is the V2 historical comparison winner on pooled validation MAE. Retain the V1 naive decision and withhold operational forecasts. The short-series comparison offers evidence of lower average error over these folds, with losses at the shortest leads and poor interval coverage. The known tail cannot confirm generalization.

## Reproduce

> For a new installation, follow [INSTALL.md](INSTALL.md) section 8. The commands below reuse milestone-era project names and are kept as the record of the measured run.

Use the existing Compose projects and their local env files as in [Gold](BACKEND_GOLD.md). Substitute actual project names. The lab runs as a one-off container with the restricted API credentials and no published port. The production analytics image does not install lab packages.

```powershell
docker compose -p datapilot-bronze-fixtures run --build --no-deps --rm lab python -m unittest -v lab.test_lab
docker compose -p datapilot-bronze-fixtures run --build --rm checks
docker compose -p datapilot-bronze run --build --no-deps --rm -T lab
```

The last command prints one JSON document. Keep it local, under ignored `artifacts/` if saving it. The CLI writes no model files. Use Linux x86-64 CPU wheels. The image pins the Python base, OpenMP runtime, [library stack](../lab/requirements.txt) and the [frozen API runtime](../lab/runtime-requirements.txt) recorded in the [provenance lock](../lab/v2_provenance.json). It does not inherit later API-only packages such as SQLGlot. No keys or external inference are needed. Do not run fixture checks on Olist.

The manifest records the Gold release identity, source, coverage, Python and package versions, machine architecture, frozen [settings](../lab/protocol.json), protocol commit and a content hash of the evaluator, models, settings, lab pins and reused V1 source. Two local runs matched exactly after removing timings. Compare reports only after checking both the implementation revision and release identity. A failure exits nonzero. Discard incomplete output. Never substitute a different model when one fails.

## Method and audit trail

The [protocol](LAB_PROTOCOL.md) was committed at `f556854` before running comparisons. [V1](FORECASTING.md) remains frozen at `3ac7991`. Its last-week and four-week baselines reproduce to the displayed precision. Both versions use all-status arrivals in one read-only repeatable snapshot. A week starts Monday and the cutoff is exclusive. A missing row fails validation. Explicit zeros stay in the series.

The [multi-step rolling-origin design](https://otexts.com/fpp3/tscv.html) uses 30 initial weeks followed by nine eight-week validation blocks. Each tunable model gets two or three inner origins using only already available data. The report retains inner offsets in weeks from the first Monday, grid scores in protocol order and the winning parameters per fit. With this little information, no annual effects, order searches or external regressors are estimated. The first 30 observations give 26 supervised training rows. Both boosting engines learn one-step differences with identical causal features and generate eight predictions recursively. No held-out actuals enter the path. Constant training samples use their observed level. Nonconstant series with perfectly constant differences cannot identify the chosen stationary change model reliably and fail explicitly.

## Measured validation

The local release had 99,438 arrivals in 110 interior weeks. Errors use 72 targets from 2017-04-03 through 2018-08-19. MAE and RMSE are in orders. Skill is the percentage reduction in MAE against persistence. WAPE uses pooled actual volume. Skill is undefined for zero baseline MAE and WAPE is undefined for zero actual volume.

| Model | MAE | RMSE | WAPE | Skill | Band coverage |
| --- | ---: | ---: | ---: | ---: | ---: |
| Last week | 249.14 | 354.36 | 19.39% | 0.00% | 67.5% |
| Mean of four | 257.47 | 392.40 | 20.04% | −3.34% | 62.5% |
| Simple smoothing | 239.74 | 363.66 | 18.66% | +3.77% | 62.5% |
| Damped Holt | 256.64 | 386.75 | 19.98% | −3.01% | 62.5% |
| ARIMA(1,1,0) | 255.44 | 366.17 | 19.88% | −2.53% | 60.0% |
| XGBoost | 223.38 | 356.99 | 17.39% | +10.34% | 67.5% |
| LightGBM | 216.08 | 348.12 | 16.82% | +13.27% | 62.5% |

### Lead matters

Each LightGBM lead below has nine scored weeks and just five interval evaluations. The improvement is concentrated at longer leads. A one-week planning decision would require a separately defined objective.

| Lead | MAE | RMSE | WAPE | Skill |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 152.03 | 203.57 | 12.16% | −15.27% |
| 2 | 391.81 | 675.62 | 27.61% | −2.39% |
| 3 | 251.00 | 397.42 | 19.64% | −6.61% |
| 4 | 232.50 | 338.93 | 19.30% | +15.25% |
| 5 | 184.95 | 245.94 | 15.33% | +9.88% |
| 6 | 152.74 | 196.28 | 12.18% | +37.57% |
| 7 | 190.86 | 215.50 | 14.87% | +30.40% |
| 8 | 172.75 | 230.96 | 12.52% | +29.39% |

### Uncertainty and coverage shift

Each empirical 80% interval uses absolute errors for the same lead from earlier completed folds only. No bands appear in the first four folds. LightGBM covered 25 of 40 eligible targets with mean full width 1,105.08 orders. The interval sample is tiny and dependent. The data do not establish reliable calibration or simultaneous eight-week coverage. See [Xu and Xie on time-series prediction intervals](https://proceedings.mlr.press/v139/xu21h.html) for the additional assumptions involved in formal guarantees.

The first eight weeks had 13 active days out of 56. The final validation block had 56 and 12,843 orders. The known tail had 25 active days and 1,219 orders, down 90.51%. The final six weeks contributed only 18 orders. These changes could reflect data collection, demand or both. The snapshot cannot establish the cause or reconstruct late-arriving records. The report includes all weekly counts, active days, edge totals and adjacent eight-week changes aligned backwards from the last Monday cutoff.

**Exploratory only, 2018-08-20 to 2018-10-15 exclusive.** LightGBM had MAE 1,488.00 and WAPE 976.54%. Naive had MAE 1,722.63 and WAPE 1,130.52%. All seven models missed all eight intervals. No tail score affected selection or tuning. Obtain an independently complete future window before considering operational use.

**Sensitivity only.** Leaving one fold out of scoring at a time kept LightGBM first in eight of nine comparisons. Omitting the 2018-01-08 block put XGBoost first. The fits were unchanged. This check is descriptive and cannot establish statistical significance.

### Runtime

One local CPU run took 0.299 seconds for evaluation, including nested tuning, scoring, sensitivity and exploratory reuse. This excludes imports, Docker startup, database access and serialization. Across nine validation origins, LightGBM took 55.47 ms for tuning, 6.23 ms for final fits and 1.69 ms for eight-step inference combined. XGBoost took 111.04, 10.83 and 8.45 ms respectively. Fixed configurations bypass tuning. Timings are machine dependent.

See the [proposed Lab API](FORECASTING_LAB_API.md) for a review-only interface. No reporting views or analytics endpoints change.
