# Forecasting Lab API

The [OpenAPI contract](../contracts/openapi.yaml) defines the two historical read operations. The [artifact schema](../contracts/forecasting-lab-artifact.schema.json) is a Draft 2020-12 entry point referring to the `LabArtifact` component in the same OpenAPI file. Register the parsed local YAML document under its file URI when resolving the schema. Both use the [frozen V2 protocol](LAB_PROTOCOL.md) and its [machine settings](../lab/protocol.json). The V1 decision remains naive. V2 selected LightGBM on historical Olist validation and withheld operational forecasts.

## HTTP behavior

| GET route | Query | Successful response |
| --- | --- | --- |
| `/api/v1/forecasting-lab/comparison` | Empty | Identity, manifest, all weekly actuals, diagnostics, both split summaries and leave-one-fold-out sensitivity |
| `/api/v1/forecasting-lab/backtest` | Required `run_id` and `model`. Optional `split` defaults to `validation` and also accepts `exploratory_tail`. | Identity and one model's chronological folds for the requested split |

Treat names and values as case-sensitive after URL decoding. Reject unknown, duplicate, empty and missing required parameters, including duplicate names written with different percent encodings. Validate the full decoded ID as exactly 64 lowercase hex characters. Validate input before touching the artifact or database. The model enum and frozen tie order are `naive`, `mean4`, `ses`, `holt`, `arima`, `xgboost`, `lightgbm`. The ID only selects the current validated run by equality. Request data never supplies a path, SQL fragment, model filename or revision selection.

Both routes reuse the v1 error envelope and set `X-Request-ID` and `Cache-Control: no-store` on success and error. The error body request ID matches the header. Reuse loopback-only CORS.

| Status and code | Condition |
| --- | --- |
| 422 `VALIDATION_ERROR` | Query validation failed. |
| 503 `DATA_UNAVAILABLE` | Database or snapshot unavailable. Artifact missing, unreadable, rejected by validation, stale or incompatible. A syntactically valid requested run differs from the active run. |
| 500 `INTERNAL_ERROR` | Unexpected server failure. |

Use the current generic messages and safe logs. Return neither partial results nor details about local paths, private rows, credentials, or internal failures. On a run mismatch the client discards cached panels and reloads comparison.

## Artifact and publication

The offline publisher converts a complete frozen V2 benchmark report from one Gold release into the artifact. Its payload contains one comparison and exactly one complete backtest for each of the 14 model/split pairs. Store the backtests in validation leaderboard order, with validation immediately followed by exploratory tail for each model. Each carries the same identity as comparison. The API selects the requested projection from this payload. Timing totals come from V2 fold timing. All three values are milliseconds. Tuning includes inner fits and scoring. Fit and inference measure the final outer path. Drop the CLI's overall `evaluation_seconds`. Keep the full protocol settings, machine, Python and installed distribution versions in the manifest.

The sole read path is `/app/artifacts/forecasting-lab/current.json` in the API container. Mount its dedicated parent directory read-only so an atomic file replacement is visible on the next open. Read only a regular file, without following symlinks, through one descriptor. Check type and size on that descriptor and read at most 1,048,577 bytes. Reject empty files or files larger than 1,048,576 bytes. Require strict UTF-8 without a BOM and exactly one JSON document. Reject nesting beyond 32 object or array levels, duplicate property names and nonfinite numbers. Reject invalid Unicode, booleans in numeric fields and integer fields encoded with fractional or exponent syntax. The JSON Schema supplies structural validation. The reader and publisher also enforce the rules below.

Use one canonical encoding for digests. With Python 3.12 JSON types, serialize using `json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode("utf-8")`. Sort keys by Unicode code point and preserve array order and exact string contents. Keep integers as integers and parse fractional or exponent numbers as finite binary64. This is a versioned encoding for this contract. The artifact's on-disk JSON may include whitespace.

- `payload_sha256` is the lowercase SHA-256 of the canonical `payload` object, including timing. It detects corruption. The read-only mount and publisher write permissions establish the trust boundary.
- `run_id` is the lowercase SHA-256 of the canonical object with these exact keys and values:

| Key | Value |
| --- | --- |
| `schema_version` | Artifact schema version, integer 1 |
| `dataset_version`, `source`, `revision_sha256` | Comparison identity values from the benchmark report |
| `coverage_start`, `coverage_end` | Diagnostic date strings from the benchmark manifest coverage tuple |
| `manifest` | The complete comparison manifest with the frozen settings in their original numeric types |

Wall times, results, warnings and publication timestamps are outside run identity. Canonical settings must match `lab/protocol.json`, including array order and numeric representation. Verify artifact schema version and frozen protocol commit, settings and the expected frozen V2 evaluator revision before serving. Pin that revision from the approved offline build of the frozen source. The V2 hash includes `backend/main.py`, so recomputing it from a future API checkout would identify a different evaluator.

The publisher serializes updates under an exclusive lock in the host directory. Validate the full artifact and recheck its Gold identity immediately before publication. For a currently published run with the same ID, compare canonical payloads after removing fold `timing` and summary `timing_totals_ms`. An identical timing-free payload is an idempotent success and leaves the existing bytes in place. A mismatch fails publication. For a new run, write a uniquely named temporary file in the same directory and filesystem, then flush and fsync it, close it, atomically replace `current.json`, and fsync the directory. Clean temporary files after failures. Publication requires a mount/filesystem that supports atomic replacement. Never rewrite a published inode. A reader sees the previous or next complete artifact even if an update occurs mid-request. A local file and Gold are separate publication systems, so a mismatch during rollout yields 503.

After validating request and artifact, use the existing `snapshot()` without analytics date parameters. In its read-only, repeatable-read transaction, compare `dataset_version`, `source`, `coverage_start` and `coverage_end` to `gold.v_dataset` and select the response from the same pinned artifact before leaving the transaction. Snapshot equality is evaluated once per request. A concurrent Gold replacement may leave the request on the older MVCC snapshot. A subsequent request observes its own snapshot and artifact and can return 503 until the releases agree. Use the existing restricted role and timeouts. The API needs no new grants, warehouse scans, training, ML dependencies or model loading.

## Local publication and deployment

The [V2 provenance lock](../lab/v2_provenance.json) records the source commit, evaluator revision, protocol settings digest, interpreter, architecture and exact installed package versions from the verified frozen image. The API entry point extends the analytics app in a separate module so the frozen `backend/main.py` remains byte-identical. The Lab benchmark image keeps its original dependency set. The API image includes only the pinned JSON Schema validation stack in addition to the analytics runtime. Schema references resolve through an explicitly populated local registry.

Use an existing complete report from the pinned evaluator, or reproduce it in isolation from the frozen source and image. Put the report under ignored `artifacts/` and create the dedicated output directory before starting the API. Use the existing environment file and project name. Run the publisher once, then start or recreate only the API if it needs the new image or mount. Later artifact publications become visible without an API restart.

```powershell
New-Item -ItemType Directory -Force artifacts/forecasting-lab | Out-Null
docker compose --env-file $envFile -p $project run --build --no-deps --rm lab-publisher /input/dp04b-v2-449a769.json
docker compose --env-file $envFile -p $project up --no-deps --build -d api
```

The publisher runs inside Linux Docker. It requires advisory `flock`, same-directory atomic replacement and file and directory `fsync` support on the mounted filesystem. The Windows-backed Docker bind mount passed open-descriptor replacement, exclusive locking, pre-replacement failure and fsync tests. These checks cover what the Linux guest observes. They cannot establish durability through a Windows host power loss. If replacement or directory fsync fails, the publisher reports failure and uses no copy fallback. A failure after successful replacement but before durable directory sync can leave the new complete file visible. Validate the current artifact and retry publication after the filesystem is healthy. An invalid existing entry requires operator investigation before it can be replaced.

## Cross-field validation

Validate the entire artifact before serving either route. Keep dates ISO calendar dates and bounds half-open. All counts are safe JSON integers. Measurements are finite numbers in orders unless otherwise specified. Preserve nulls and raw precision. Warnings are ordered exactly as listed here. Both sources use `historical_only`, `known_tail`, `few_calibration_folds`. Olist appends `coverage_shift`, `undercoverage` for the frozen release. Synthetic fixtures carry the base warnings only.

- Derive the first interior Monday and exclusive stop with V1's boundary-week rule, excluding both weeks touching coverage edges, including when a bound is itself a Monday. The series is gap-free and Monday-aligned. V2 Olist requires first Monday 2016-09-05 and 110 weeks. This API version accepts 50–110 complete synthetic weeks. Keep zero counts. Require `active_days <= min(7, orders_placed)` and zero active days exactly when volume is zero. Match diagnostics to the series, using eight-week blocks aligned backwards from the stop and excluding the initial incomplete block. The first block and blocks following zero volume have null change. Compute other changes as `100 * (current / previous - 1)`. Edge orders are source counts from the offline daily spine.
- For `N` interior weeks, reserve the final eight for the known tail and set `K = floor((N - 8 - 26) / 8)`. The first validation cutoff is offset `N - 8 - 8*K` weeks from the first Monday. Use `K` disjoint folds at eight-week increments, followed by one exploratory fold at offset `N - 8`. Olist has nine validation folds with train lengths 30, 38, …, 94, and tail train length 102. Match split ranges, fold counts, cutoffs, training lengths and weekly phase labels. Points have leads 1–8 in order, dates starting at the cutoff and actuals matching the shared series.
- Require the frozen config for the fold's model. Fixed models carry empty inner arrays. Tunable models carry the latest up to three complete, disjoint eight-week inner blocks with at least 14 training weeks, ascending by origin offset. The first short synthetic fold may have one inner origin. Match the two loss entries to frozen grid order and select the first lowest score. The artifact records inner scores from the offline evaluator.
- Require `calibration_n` equal to the prior completed validation fold count for that model. The first four origins have null intervals. Thereafter use the earlier same-lead absolute errors and their one-based order statistic `ceil((n+1)*0.8)`. Lower bound is clipped at zero, upper bound is prediction plus radius. Validate both bounds and their relationship to the prediction. The 80% target is marginal and descriptive. The sample is small and dependent, and the known tail supplies no independent generalization evidence or simultaneous coverage guarantee.
- Reconcile fold, pooled and lead metrics to points and the matching naive path. MAE and RMSE are in orders. WAPE is `100 * sum(abs_error) / sum(actual)` and is null at zero volume. Skill is `1 - sum(abs_error) / sum(naive_abs_error)` and is null at zero naive error. `n` counts target weeks and `interval_n` counts scored bands. Coverage is the fraction of inclusive hits and mean width is the mean of upper minus lower, both null when no bands exist. Reconcile summary timing to the sum of fold timings. Check discrete values and nullability exactly. For computed real-valued metrics, bounds, block changes and timing sums allow absolute or relative error up to `1e-9` against the recomputed value.
- Require all seven models exactly once in each split summary and one backtest per model/split pair. Recompute pooled validation MAE using the frozen scorer's operation order and rank by its unrounded value, then candidate order on exact ties. The first model is selected and the tail uses the same order. Recompute sensitivity by omitting each validation fold from scoring, using mean remaining fold MAE by model and the same tie rule. Require rows in omitted-cutoff order. Neither tail nor sensitivity participates in primary selection. Never use tail actuals for tuning, calibration, or a later refit.

## Synthetic CI and acceptance

Generate artifacts offline from deterministic complete daily fixture spines. All fixture edge days have zero volume. Match the fixture Gold identity tuple. Use versioned synthetic IDs, frozen settings and a pinned manifest in contract tests. Serialize with fixed or zero timings for reproducible bytes. Keep CI independent of Olist, the running Docker project, network services and ML execution in the API image.

| Fixture | Expected evidence |
| --- | --- |
| 50 weeks of 2 orders per day, starting on Monday 2020-01-06 after a one-day leading edge and followed by a three-day trailing edge | 26 initial weeks, two validation folds, one tail, six aligned blocks. Each model forecasts 14, naive wins the tie, and all intervals stay null. Tuned first-fold inner origins are `[18]`. |
| 110 interior weeks of zero orders with the same first Monday and edge lengths | Nine validation folds and one tail. Keep every zero week. MAE/RMSE are zero, WAPE/skill are null, and block changes are null. Validation bands appear in the last five folds, with 40 eligible points, coverage 1 and width 0. |
| 102 interior weeks of 100 orders per week, then eight zero weeks, using the same calendar convention | Distribute 100 orders per week deterministically across seven days. Validation selects naive on the tie. All tail points remain 100 with bounds `[100,100]`. Tail MAE is 100, WAPE is null, skill is 0 and coverage is 0 of eight. |

Before implementation is accepted, run the following using synthetic fixtures.

- Validate both response schemas and the artifact entry point offline. Compare the existing four analytics OpenAPI operations and transitively referenced components with the baseline and run their existing tests. Keep V1/V2 source, settings and tests frozen.
- Exercise all 14 backtest selections, the default split, correct headers and request IDs, exact config shapes, phase labels, all seven ordered models and timing-independent run IDs. Mutate timings and confirm the payload digest changes. Confirm same-run publication is idempotent and changed timing-free evidence under the same ID is rejected.
- Exercise extra, missing, blank, duplicate and wrong-case parameters and malformed IDs. Verify 422 precedes artifact and DB access. Verify 503 for well-formed old IDs, stale dataset versions, mismatched source or coverage, missing artifacts, unsupported schema or evaluator revision and simulated DB unavailability. Inject an unexpected failure for 500.
- Reject oversized, truncated and invalid UTF-8/JSON, duplicate keys, nonfinite numbers, wrong types, extra keys, symlink files, wrong digest, incomplete model/split sets, mismatched identities, misaligned dates, invalid phase, invalid configurations, wrong winners and broken interval or metric arithmetic. Recompute the digest after semantic mutations so the tests exercise cross-field checks.
- Pause readers after opening the file and publishers before replacement. Verify descriptor stability, old-or-new complete artifacts, a failed pre-replacement write preserving the previous artifact, and serialized writers. Replace Gold before and after snapshot acquisition. Verify same-snapshot success or 503, including updates between the two panel requests. Confirm the request path neither queries training data nor imports ML libraries.
