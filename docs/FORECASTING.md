# DP-04 weekly order arrivals

**Decision.** Keep last-week persistence as the benchmark. It minimized validation MAE. Withhold an operational forecast because all three models failed badly at the historical boundary. The final zero projections follow mechanically from the last observed week. They provide no evidence that demand ended.

## Reproduce locally

Use the running [Gold project](BACKEND_GOLD.md) with its own Compose project name and local env file. Run the tests on the separate synthetic project initialized with both migrations as described in [Silver](BACKEND_SILVER.md).

```powershell
docker compose -p datapilot-bronze-fixtures run --build --rm checks python -m pytest -q tests/test_forecast.py
docker compose -p datapilot-bronze run --build --no-deps --rm api python -m backend.forecast
```

The second command uses the existing API image in a one-off container. It reads release metadata and only `purchase_date` and `orders_placed` from Gold in one read-only REPEATABLE READ transaction. It prints JSON to stdout. Keep the report local. Record the Git revision and `dataset_version` together when comparing runs. The algorithm uses Python's standard library and no random sampling.

## Evaluation protocol

1. Count all orders by local purchase date, including canceled and unavailable orders. Require exactly one row per day in published coverage. Missing, duplicate, out-of-order or invalid rows stop evaluation. A reported zero remains zero. Exclude the two calendar weeks touching the first and last observed dates, even at aligned boundaries. Keep every interior Monday through Sunday.
2. Predict eight weekly counts at once at the start of Monday. All input dates precede that Monday. Reserve the final eight weeks as one untouched block. Work backwards from its start in eight-week blocks until another fold would leave fewer than 26 training weeks. Evaluate those folds chronologically with expanding training prefixes. At least two validation blocks are required, so fewer than 50 interior weeks fails explicitly.
3. Use fixed candidates chosen for short histories. **Naive** repeats last week's count. **Mean4** repeats the preceding four-week mean to smooth short spikes. **KNN5** searches earlier four-week sequences by squared Euclidean distance in counts. Average the five closest subsequent eight-week paths by horizon, preferring recent examples on distance ties. This tests whether similar recent levels and shapes precede similar paths. All neighbor labels must finish before the cutoff. No scaling, imputing or fitting on the full series. No lifecycle variables, future status or within-block observations enter predictions.
4. Select on pooled validation MAE, favoring naive on ties. Score every candidate once on the final block from the same origin. Refit the preselected rule on all interior weeks only after scoring. The refit is a historical illustration. The CLI reports cutoff dates, training lengths, actual volumes, per-fold scores and signed MAE differences from naive. Negative differences favor the candidate.

MAE is total absolute error divided by weeks. WAPE is 100 times total absolute error divided by total actual orders. Pool errors and volumes across folds before division. WAPE is null at zero volume. Zero-volume weeks still contribute their full errors. Forecasts are scored before display rounding.

## Local Olist decision record

The [Olist snapshot](DATA_MODEL.md) covers 2016-09-04 through 2018-10-17 inclusive. Of 99,441 orders, three were in the excluded boundary weeks. All 110 interior weeks from 2016-09-05 through 2018-10-14 are retained, including 11 zero weeks. The first 30 weeks initialized the first fold. Nine folds scored 72 weeks from 2017-04-03. The final holdout was [2018-08-20, 2018-10-15).

| Model | Validation MAE | Validation WAPE | Holdout MAE | Holdout WAPE |
| --- | ---: | ---: | ---: | ---: |
| Last week | 249.14 | 19.39% | 1,722.63 | 1,130.52% |
| Four-week mean | 257.47 | 20.04% | 1,739.38 | 1,141.51% |
| Five neighbors | 294.34 | 22.91% | 1,355.65 | 889.68% |

Each validation cell below gives MAE in orders per week followed by WAPE. The four-week mean won four folds, but its larger misses in other folds left it behind last-week persistence overall.

| Monday cutoff | Training weeks | Last week | Four-week mean | Five neighbors |
| --- | ---: | ---: | ---: | ---: |
| 2017-04-03 | 30 | 162.63 / 23.33% | 146.13 / 20.96% | 390.68 / 56.04% |
| 2017-05-29 | 38 | 91.75 / 11.14% | 81.13 / 9.85% | 193.23 / 23.46% |
| 2017-07-24 | 46 | 67.63 / 6.88% | 109.38 / 11.13% | 199.75 / 20.33% |
| 2017-09-18 | 54 | 138.38 / 13.32% | 69.94 / 6.73% | 153.10 / 14.74% |
| 2017-11-13 | 62 | 521.50 / 32.72% | 594.50 / 37.30% | 630.78 / 39.58% |
| 2018-01-08 | 70 | 317.88 / 18.69% | 541.13 / 31.81% | 270.98 / 15.93% |
| 2018-03-05 | 78 | 288.38 / 17.86% | 106.13 / 6.57% | 157.78 / 9.77% |
| 2018-04-30 | 86 | 312.50 / 20.76% | 299.25 / 19.88% | 257.48 / 17.11% |
| 2018-06-25 | 94 | 341.63 / 21.28% | 369.63 / 23.02% | 395.28 / 24.62% |

The first eight interior weeks recorded orders on only 13 of 56 days. The last validation block recorded 12,843 orders on 56 active days. The holdout recorded 1,219 orders on 25 active days, with just 18 orders across the final six weeks. An independent SQL aggregation confirmed these counts. KNN had the smallest holdout error but lost to naive in validation by 45.20 orders per week. Switching on the holdout would invalidate the selection protocol.

The snapshot cannot distinguish changing collection coverage from a real collapse in arrivals. It also lacks historical ingestion timestamps to verify real-time availability. The refit's eight weeks start on 2018-10-15 and end before 2018-12-10. Excluded partial-week observations never enter the refit. Require a later, independently verified complete observation window before evaluating operational use.

## Proposed API for review only

Propose `GET /api/v1/forecasts/weekly` with no query parameters. The approved analytics routes and OpenAPI file remain unchanged. Serve a precomputed historical evaluation only when its dataset version matches the current Gold release. Never train during a request.

| Required response field | Type and semantics |
| --- | --- |
| `dataset_version`, `model_revision` | Nonempty strings identifying the Gold release and forecast code revision |
| `source`, `usage` | `olist` or `synthetic`, and the literal `historical_evaluation_only` |
| `selected` | `naive`, `mean4` or `knn5` selected before holdout |
| `forecast_cutoff`, `horizon_weeks` | ISO Monday date, exclusive training end and first forecast start, and integer 8 |
| `forecast` | Eight chronological objects with ISO Monday `week_start` and nonnegative two-decimal string `expected_orders` |
| `validation`, `holdout` | Each has ISO `start_date`, exclusive `end_date`, integer `fold_count` and `scores` keyed by all three model names. Each score has two-decimal strings `mae` and `wape_pct`, with null WAPE at zero volume |
| `warnings` | Array of strings including `coverage_unverified` for the reviewed Olist release |

Display the historical label and warnings next to projections. Require a matching dataset version when combining with analytics. Reuse v1 request IDs, no-store headers and error envelopes. Reject any query parameters with 422. Return 503 for missing, stale or insufficient data and 500 for unexpected failures.
