# DP-06B Data Quality Center: evidence foundation


> **Superseded in part by [DP06B_INTEGRATION.md](DP06B_INTEGRATION.md).** The retention SQL and OpenAPI proposal files named below were replaced by `infra/quality.sql` and the generated blocks in `contracts/openapi.yaml`; `failed_records` is now `failure_rows`; records are canonical text, not jsonb; eligibility is fail-closed.

Status: local, uncommitted, awaiting owner review. Nothing here changes publication, production routes, `contracts/openapi.yaml`,
infra or Olist data. Live DB behaviour and a real dbt `run_results.json` were **not** exercised (see Verification).

## 1. Quality inventory (what exists today)

| Area | Where | Notes |
| --- | --- | --- |
| Implemented dbt tests | `warehouse/dbt/models/schema.yml`, `tests/*.sql`, `tests/gold/*.sql` | 48 tests from a real `dbt parse`: 24 not_null, 8 unique, 7 relationships, 1 accepted_values, 8 singular |
| Tests that gate publication | `warehouse/gold.py` `replace_snapshot` | every dbt result must be success/pass; `grains, rollups, daily, cohorts, reconciled, reviews` must be present and passed. `amounts` and `line_keys` gate Silver builds only |
| Publisher checks | `gold.py`, `gold_validation.py` `verify_publication` | candidate build/invocation/batch binding, metadata, KPI chronology, status counts, eligibility, category validity, category GMV reconciliation |
| Reconciliation evidence | `silver.reconciliation` (private schema) | per source file: ledger, Bronze, retained counts + boolean |
| Execution-only evidence | dbt `run_results.json`, `manifest.json` (ephemeral `/tmp/target`), `candidate.*`, `silver.reconciliation` | exists only during a publish |
| Discarded after publication | all of the above, the invocation id (survives only as candidate table comments) | |
| Retained today | `published.dataset` (version, source, coverage, published_at) | |
| Cannot be reconstructed | any execution outcome, failed counts, durations, reconciliation counts of the published Olist dataset | test definitions prove nothing about past runs |

## 2. Implemented

* `backend/quality.py`: strict typed domain. Dimensions (9), statuses `passed|failed|errored|skipped|not_executed|unavailable`, check definition,
  result, model execution, reconciliation row, publication evidence, canonical serialization, SHA-256 digest, validation, summaries, object claims.
* `backend/quality_collect.py`: inventory builder from a dbt manifest and the validated collector (`collect`). Reused, not duplicated: the publisher
  remains the only gate; the collector records what dbt and the publisher reported.
* `backend/quality_http.py`: isolated FastAPI adapter and OpenAPI proposal generator. **Not imported by `backend.api`/`backend.main`** (a test asserts it).
* `docs/DP06B.openapi.json`: generated proposal with four examples. `docs/proposals/DP06B_retention.sql.proposed`: storage/privilege/transaction proposal.
* Tests: `tests/test_quality.py` (59, executed), `tests/test_quality_postgres.py` (6, env-gated, not executed), `tests/dbt_fixture.py` (fixtures).

### Supported checks: 59 declared
40 dbt generic (completeness 24, uniqueness 8, referential_integrity 7, validity 1) + 8 dbt singular (consistency 3, aggregation_reconciliation 3, uniqueness 1, source_reconciliation 1; see
`quality_collect.SINGULAR`) + 7 publisher gates + 4 runtime observations (3 reporting-view column conformity, 1 coverage range).
Dimension totals in the current inventory: completeness 25, uniqueness 9, referential_integrity 7, consistency 5, aggregation_reconciliation 4,
validity 3, schema_conformity 3, temporal_coverage 2, source_reconciliation 1.
Singular-test classification is curated; an unclassified test makes inventory generation fail rather than guess.

## 3. Evidence semantics
* A definition is always only *declared*. A result exists only when a validated artifact (or a live observation) recorded it.
* `unavailable` (no trusted evidence) and `not_executed` (evidence exists but has no result for the declared check) are never passing and never counted as passed.
* dbt mapping: pass→passed, fail→failed, warn→failed (reason recorded), error→errored, skipped→skipped.
* `failed_records` only from dbt's `failures` field, only for passed/failed; absent means unknown (null), never 0. `passed` with failures>0 and `failed` with 0 are rejected.
* No thresholds, durations or scores are invented. Summaries are counts with denominators (`declared`, `executed`), plus failed-record totals with the number of checks that reported one.
* Publisher-gate `passed` is recorded only after `verify_publication` succeeded inside the publication transaction; otherwise `unavailable`.
* Reconciliation rows are exact integers (<= 2^53-1); `reconciled=true` requires equal ledger/Bronze/retained counts. A mismatch is recorded as-is.

## 4. Artifact identity and trust model
Association requires: manifest and run_results invocation ids equal the **publisher-supplied** invocation id; same dbt version; schema versions manifest v12 / run-results v6;
dataset version parses as `<source>-<archive sha256>-<definitions revision>` with the revision equal to the publisher's; `args.vars.batch_id` equals the batch;
inventory digest equals the inventory rebuilt from this manifest; no duplicate or unknown ids; duplicate JSON keys, NaN and oversize (4 MiB / 16 MiB) rejected;
failed or missing results are *recorded* as such (availability `partial`) rather than hidden. Only whitelisted fields are read; SQL, messages, adapter responses,
relation names, paths and env are dropped (tested with sentinel strings). The evidence digest gives **integrity, not authenticity**: anyone able to write the
evidence can re-seal it. The protection is that only the publisher role writes it, inside the publication transaction.

## 5. Atomic retention (proposal, not implemented)
`docs/proposals/DP06B_retention.sql.proposed`: one table `published.quality_evidence` (singleton, FK + unique on `dataset_version`, digest, JSONB), view
`gold.v_quality_evidence` for `datapilot_api`, insert/delete/select for `datapilot_dbt`, no UPDATE. Written inside the existing `db.transaction()` after
`verify_publication`, under advisory lock 71002, so failed validation, failed publication, rollback, interruption and concurrent attempts leave dataset and evidence
consistent; readers keep the previous pair (MVCC); a repeated version returns `already_published` before any write. Stale reads are rejected by comparing
`dataset_version`. Open owner decision: should a collector failure block publication (proposed) or publish without evidence. Requires approval: publication change,
migration, grants. `revision()` hashes `gold.py`/`gold.sql`, so wiring this in will legitimately produce a new definitions revision and dataset version.

## 6. Historical behaviour
The existing Olist publication has no retained evidence and none can be reconstructed. The API reports `evidence.availability = "not_retained"`; the 55
dbt/gate checks are `unavailable`; only the 4 runtime observations (view columns, coverage range) can be `passed`/`failed`. Nothing is backfilled or republished.

## 7. Catalog connection (no catalog change)
All checks reference DP-06A object ids (validated by `check_catalog`). `object_claims(evidence, inventory)` returns, per object and **per publication**, the
recorded model execution status and check outcomes. A future catalog could use it to upgrade the per-claim `transformation_execution` for that publication only
when validated evidence for that exact dataset version exists; edges are never globally elevated and `catalog.py` is untouched.

## 8. Proposed API (read only, not registered, not in the approved contract)
`GET /api/v1/quality` (summary + publication/evidence state), `GET /api/v1/quality/checks` (filters `dimension,status,kind,object_id`; `page<=100`, `page_size<=100`),
`GET /api/v1/quality/checks/{check_id}`, `GET /api/v1/quality/evidence` (identity, model executions, reconciliation rows and totals). Conventions as the catalog API:
request id, `Cache-Control: no-store`, one error envelope (422/404/405 `Allow: GET`/500/503), repeated or unknown query params rejected. Degraded states:
`retained | not_retained | unobserved | invalid` (`rejection_code` explains invalid). Schemas and four labelled examples (complete synthetic, failed/incomplete synthetic,
historical Olist, observation unavailable) are in `docs/DP06B.openapi.json`; regenerate with `python tests/dbt_fixture.py`.
Separate requests are not one snapshot: clients must compare `dataset_version` across responses.

## 9. Frontend consumption guide
1. Call `/quality`; render `publication.evidence.availability` first. If not `retained`, show `explanation` and treat every `unavailable` as "unknown", never as pass.
2. Show `coverage.executed / coverage.declared` and `by_status` as counts; do not compute a score. `failed_records.total` is a lower bound (see `reported_for_checks`).
3. Page `/quality/checks` for the table; filter by `status`/`dimension`; link `objects[]` to catalog ids (`/api/v1/catalog/objects/{id}`).
4. `/quality/evidence` for provenance (invocation, dbt version, recorded timestamps) and reconciliation per file; `identity === null` means nothing retained.
5. If `dataset_version` differs between responses, refetch.

## 10. Verification
Executed on the host (Python 3.12, pytest 9.0.2): `tests/test_quality.py` 59 passed; with the existing catalog tests (`test_catalog.py`, `test_catalog_http.py`) 178 passed, 1 skipped.
Mutation checks (temporarily disabling a guard, then restoring it): invocation check, duplicate-result check, digest check, passed-with-failures check,
stale-evidence check, revision check and reconciliation-consistency check, all caught by tests (7/7).
**Not executed:** full 556-test regression; Copilot fault-injection; any Docker/DB run (free RAM 2.8 GiB < 4 GiB floor); `tests/test_quality_postgres.py` (6 gated tests);
the proposed SQL (never run against PostgreSQL); a real dbt `run_results.json` (the fixture is **synthetic**, written from dbt's documented v6 layout; the manifest
fixture is derived from a real `dbt parse`); `graphify update` (not run by policy).

## 11. Remaining gates
Owner decisions: collector-failure policy, retention schema/grants, production route registration, contract addition. Then: run `test_quality_postgres.py` on a disposable
PostgreSQL, capture a real `run_results.json` in the isolated checks image and compare it with the collector (fields assumed: `unique_id`, `status`, `failures`,
`timing[].name == "execute"`), consolidated CI regression. Live scheduling/alerting belong to DP-06C/DP-06D.
