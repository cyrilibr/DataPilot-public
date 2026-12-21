# Engineering evidence for V1.0.0

Every figure the README quotes, with its meaning, its source and its limits. The figures are recorded for release commit `9314a3f2d0b8bebec11c43023d732a854fbd9b7b`, except where a row says it comes from an earlier milestone run on the same Olist archive.

**Do not add these numbers together.** They come from different runners, different layers and different data. For example the 43 contract-parity tests are already inside the 622 frontend tests, and the harness checks are not tests of the repository suites.

**Reproducibility labels.** *Public* means anyone with the repository can recheck it. *CI* means it is recorded in a GitHub Actions run on this commit. *Private* means it was run in an isolated environment whose raw evidence is kept outside the repository and is summarized in the [release record](RELEASE_RECORD_V1.md).

## Test suites

| Figure | Meaning | Source | Label |
| --- | --- | --- | --- |
| **622 passed**, 31 files | The whole frontend Vitest suite with `CI=true` and generated contract examples. Includes the 43 contract-parity tests | Frontend CI on `main` (run 50790788177), the PR run 50693584249, and the local rehearsal | CI, public |
| 579 passed, 1 skipped | The same suite run plainly with `npm test`. The parity test is skipped because its input is generated, not committed. Recorded at `60ae884`, whose frontend and tests equal the release | Release packaging record | Public |
| **1,404 passed, 1 skipped** | The backend pytest suite against synthetic data, with real PostgreSQL 16 in a disposable Compose project. The skipped test (`tests/test_copilot_postgres.py:23`) runs only in a separate disposable project | Backend CI on `main` (run 50790788207), the PR run 50693584152, the push run 50693579234, and the local rehearsal | CI, public |
| 9 | Lab container tests: the evaluator reproduces its frozen runtime and provenance | Same backend CI runs | CI, public |
| 30 | Stdlib repository and workflow checks (no database) | Same backend CI runs | CI, public |
| 4 | Tests of the contract-example extractor | Frontend CI | CI, public |

The skipped test and the plain-run skip are expected and are not failures.

## Runtime acceptance (private harness)

**316 check results passed** is 60 underlying DP-06D monitoring checks plus 256 supplemental check results, with none failed, skipped, unavailable or untested. Verdict `PASSED`, exit code 0. The two sets are reported separately by the harness and do not restate each other. The 256 supplemental results cover 141 distinct checks, many repeated for each scenario state and browser origin, so 316 counts results, not 316 different tests.

- The harness exercises monitoring and orchestration scenarios (for example held, lost and outage states, cancellation at the publish barrier, a publish timeout, a killed orchestrator, and database privilege boundaries) on **synthetic fixture archives of its own design**, not on Olist data.
- It ran on a Linux Docker Engine inside WSL2 with the host process namespace observed. It was not run on bare-metal Linux.
- Two mandatory browser observations (an outage state and a bounded-read state) are human attestations by the owner. The harness cannot verify them. Separate automated browser checks exist and agree.
- The harness and its raw evidence are not in this repository. The figure is therefore **not reproducible from the repository**. It is a recorded result of a private run.

## Data volumes

Bronze record counts for the Olist copy used in development (archive SHA-256 `967e41e04fc306fe604e2a693f488995a8b41e5047418f8a5c8e4abd6deca784`). **Provenance:** these counts were recorded when the loader was first validated (milestone DP-01), where they matched an independent scan of the CSV files. The release rehearsal loaded the same archive hash and published Gold facts with 99,441 orders, 112,650 order items and 103,886 payments, which agree with the order, item and payment rows below. The Bronze total was not recounted in the release run.

| File | Records |
| --- | ---: |
| customers | 99,441 |
| geolocation | 1,000,163 |
| order items | 112,650 |
| order payments | 103,886 |
| order reviews | 99,224 |
| orders | 99,441 |
| products | 32,951 |
| sellers | 3,095 |
| category translation | 71 |
| **Total** | **1,550,922** |

Source: [BACKEND_BRONZE.md](BACKEND_BRONZE.md). These are raw source records, not delivered orders or analysed observations. Purchase dates run from 2016-09-04 to 2018-10-17. The dataset is not included in this repository.

## Forecasting Lab

- **14 model/split backtests** = 7 models (`naive`, `mean4`, `ses`, `holt`, `arima`, `xgboost`, `lightgbm`) × 2 splits (`validation`, `exploratory_tail`). On the Olist run the publisher accepted the report and the API served all 14 with HTTP 200. Three fail-closed controls (an added package, altered settings, a stale Gold identity) were each rejected with no change to the published artifact.
- **Series.** 110 interior Monday weeks (including 11 zero weeks). Nine validation folds of eight weeks scored 72 target weeks. The final eight weeks are the exploratory tail.
- **Best model.** LightGBM, pooled validation MAE 216.08 orders per week against 249.14 for last-week naive (skill +13.27%). 80% interval coverage 25 of 40 eligible weeks. These values were read from the release run's published comparison (run `389b72ba…`, evaluator revision `66b9ad49…`). They equal the earlier milestone run, as expected from a deterministic frozen evaluator.
- **What it is not.** Historical evaluation on one dataset. It is not an operational forecast. Differences between engines are small, one sensitivity run put XGBoost first when a single fold was omitted, and the interval sample is tiny.

Source: [FORECASTING_LAB.md](FORECASTING_LAB.md), the release record and `lab/v2_provenance.json`.

## Operations latency

Measured on the rehearsal host against the Operations health route, once per browser origin (`127.0.0.1:5173` and `localhost:5173`):

- first request after the API started: **533 to 590 ms**
- warm requests: **1.2 to 4.5 ms**
- the frontend deadline for an Operations request is **30 s** ([DEMO.md](DEMO.md))

These are single-run measurements on a WSL2-hosted engine on a 16 GiB host. They show the 30-second deadline is far from the observed range. They are not a benchmark and not a service-level claim.

## Atomic publication and rollback

Two kinds of evidence, which are different:

1. **In-transaction rollback (CI).** `tests/test_gold.py::test_publication_gate_rolls_back_and_keeps_reader_snapshot` publishes a replacement inside the real publication transaction, injects 11 corruptions (chronology, count range, eligibility, monetary scale, over-long or bidirectional category text, reconciliation, empty category, duplicate keys, inconsistent label), checks each is rejected, and asserts a fresh connection and a repeatable-read reader still see the old snapshot. It runs on real PostgreSQL in both backend CI runs.
2. **End-to-end rejection (rehearsal).** A derived archive containing a bidirectional-control character was ingested and its publication was rejected (`publish_rejected`). The published tables, dataset version, API responses and Lab artifact stayed byte-identical. A rerun of the original archive returned `already_current`.

Not covered: no test kills the pipeline process while the publication transaction is open, and no API reader ran against the real Olist publication during a rejected replacement.

## Contract parity

- `contracts/openapi.yaml` defines **17 operations**: the Copilot turn, four analytics reads, two Forecasting Lab reads, four Catalog reads, four Quality reads and two Operations reads.
- `tools/contract_examples.py` extracts **42 response examples**. `frontend/src/api/contract-parity.test.ts` runs the production parsers over every one and fails when an example is rejected or when the example set and the checks drift apart (42 per-example checks plus one completeness test, 43 in all).
- The two Forecasting Lab routes have no contract examples, so parity does not cover them. Their behaviour is covered by backend tests and the artifact schema.

## Quality inventory

59 enforced checks over 22 dbt models (`warehouse/quality_inventory.json`, schema `dp06b-2`). The retained evidence for each publication is validated against this inventory and stored in the same transaction as the data.

## Clean-install rehearsal

All 15 checks of [RELEASE.md](RELEASE.md) section 3 passed, except a minor gap in check 13, on Ubuntu 24.04.5 under the WSL2 kernel with a dedicated Docker Engine, a fresh clone of the release commit and an empty data root. The gap in check 13 is recorded: the Lab-before-publication state was verified at the API (503), not observed in the browser UI. Two environment deviations are recorded in the release record. The Windows paths were not rehearsed.

## Release identity

- Tag `v1.0.0`, commit `9314a3f2d0b8bebec11c43023d732a854fbd9b7b`, tree `a2788a7f5c55c0894a3c2849e2213daa829b664d`.
- Gold revision `410f1773f31032d469c8859bfe99e0561c7652ba1f5ffafd950db3a2bdbaa73b` over 37 inputs.
- Lab evaluator revision `66b9ad493f28ff076e5a2bb7a3e904a17ee8c9c3c95c524fc4372e1e42b1aae5`, equal to `lab/v2_provenance.json`.
- The bill of materials is generated from Git objects with `tools/release_bom.py` ([RELEASE.md](RELEASE.md) section 1).

## Recheck it yourself

```bash
python3 -m unittest -q tests/*_check.py                 # stdlib repository checks, no Docker
python3 -m unittest -q tools/test_contract_examples.py
# frontend, with contract parity as CI runs it: see frontend/README.md
```

The backend suite needs Docker and the disposable project defined in `.github/workflows/bronze.yml`. Never run it against a database that holds real data. It publishes synthetic data.
