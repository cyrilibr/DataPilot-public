# DP-06B-I Data Quality: corrections, retention and API integration

Status: local, uncommitted diff on `feat/backend` (base `5754ccd`). Nothing is staged, committed, pushed, deployed or applied
to the active Olist database. **Not yet accepted**: the real dbt build and the PostgreSQL-backed acceptance tests have not run
(see "Remaining acceptance gates"). Supersedes the proposal statements in `docs/DP06B.md`; the retention SQL and OpenAPI proposal
files of DP-06B were replaced by `infra/quality.sql` and the generated blocks in `contracts/openapi.yaml`.

## 1. Corrected defects (each reproduced by a negative test)

| Defect | Fix |
| --- | --- |
| Missing `args` accepted (batch checked only when present) | `batch_of` requires `args.vars.batch_id`: absent -> `batch_missing`; not an exact `int` or decimal text (`bool`, float, `None`, list, `" 1"`, `"01"`) -> `batch_malformed`; other batch -> `batch_mismatch`. Association is never inferred from file proximity: the invocation id must equal the id the publisher proved from the locked candidate tables, and the batch must equal the published batch |
| Gate `"false"` accepted as passed | `check_gates`: exactly the 7 declared gate ids, every value `type(v) is bool`; strings, ints, `None`, lists, extra or missing ids -> `gates` |
| Zero reconciliation rows -> "complete" | Reconciliation is part of eligibility: exactly the nine files of `silver.reconciliation` (`SOURCE_FILES`, asserted equal to `warehouse.olist.HEADERS` and to the model's SQL), no missing/unknown/duplicate file, exact integers and booleans, every `reconciled` true. Rows are read from the locked `candidate.reconciliation` relation; its own predicate decides `reconciled` and is never recomputed. The only cross-check is that `reconciled=true` cannot contradict equal ledger/Bronze/retained counts |
| Complete evidence containing a failed test | Completeness and eligibility are separate (section 2) |
| Model coverage only implied by the inventory digest | `Inventory.models` (object id + manifest unique id) is part of the digest. Evidence must contain exactly those models; each `evidence_ref` must equal the manifest unique id; unknown, omitted, duplicated or swapped models are rejected |
| Arbitrary evidence references accepted | A dbt result's reference must equal the check's `dbt_unique_id`; a publisher gate's must be `publisher_transaction`; unavailable/not-executed results carry none |
| Pydantic coercion | All models are `strict=True`: `"1"`, `1.0`, `True`, `1` for booleans/ints/datetimes in a stored record are rejected (`schema`). Records are parsed from JSON text after a duplicate-key/non-finite/size/string-bound pre-pass |
| Unhandled exceptions on malformed input | `collect`/`prepare`/`load_*` convert every parse, type and range failure into `QualityError` with a stable code |
| `failed_records` implied record counts | Renamed `failure_rows`: rows returned by a dbt test query, not distinct customers or orders. The summary exposes `sum_of_reported_rows` with `reported_for_checks` and a note |

## 2. Evidence completeness versus publication eligibility

* `completeness` (`complete|partial`): every declared result was recorded as passed or failed and every model succeeded.
* Eligibility (`blockers(evidence, inventory)`, fail-closed; `require_eligible` raises `not_eligible`): every inventory model `success`; every mandatory dbt check `passed`;
  every publisher gate `passed`; all nine reconciliations present and `reconciled`. A complete record of a failed run is complete but has blockers.
* Only eligible evidence is stored (`dump_record` and the publisher both enforce it) and the loader re-checks it, so a stored record can never be reinterpreted as describing a failed publication.
  Diagnostic evidence for unsuccessful attempts is still producible in memory (`collect`) but is not retained; historical failed-run retention belongs to DP-06C/D.
* Tests prove each mandatory failure independently blocks: 8 dbt/model cases, each of the 7 gates, and for each of the 9 files both missing and failed.

## 3. Actual dbt artifact compatibility

The collector reads only: manifest `metadata{dbt_schema_version (v12), dbt_version, invocation_id}`, `nodes{resource_type, name, original_file_path, attached_node, column_name, test_metadata.name, depends_on.nodes, config.severity}`,
`sources{source_name, name}`; run_results `metadata{dbt_schema_version (v6), dbt_version, invocation_id, generated_at, invocation_started_at}`, `args.vars.batch_id`,
`results[]{unique_id, status, failures, timing[name=="execute"].completed_at}`. The manifest fixture is a whitelist projection of a **real** `dbt parse` (dbt 1.10.15); the shipped inventory generated from that real manifest equals the fixture-derived inventory (digest compared).
The run_results fixture is **synthetic** and written from dbt's documented layout. Whether dbt 1.10.15 emits `args.vars` as a dict and exactly these result fields is verified only by `tests/test_quality_postgres.py::test_real_dbt_artifacts_match_what_the_collector_assumes`, which has not run yet. If the real representation differs the publisher fails closed (publication refused), it never records unverified evidence.

## 4. Atomic retention

`warehouse/gold.publish` (revision algorithm untouched; the file's own bytes change, so future publications get a new definitions revision, see section 7):

1. Under the existing advisory lock 71002: compute `rev`, return `already_published` for an existing version (evidence untouched), `require_retention` (refuse before any build if `published.quality_evidence` is absent).
2. `dbt build` with `DBT_TARGET_PATH` set to a fresh per-invocation directory (`mkdtemp`, removed in `finally`); `run_results.json` and `manifest.json` are read from it.
3. One `db.transaction()`: `replace_snapshot` (candidate locks, invocation fence, batch check, unchanged) -> `verify_publication` (unchanged) -> `retain_quality`: reads `candidate.reconciliation`, builds the identity (version, batch, invocation id from run_results metadata, the same `rev`), records the 7 gates as `True` only now (after `verify_publication` returned), calls `quality_collect.prepare` (inventory from THIS manifest, validated collection, fail-closed eligibility, canonical record), replaces the evidence row, then reads it back in the same transaction and requires the stored text to match the record, to be joined to the new dataset row, and to reload via `load_record`.
4. Any exception (existing validation, collector failure, eligibility failure, insert/constraint failure, identity mismatch, reload failure) rolls back the dataset and the evidence together; readers keep the previous pair (MVCC). Concurrent attempts fail fast on the lock.

Unit-level proof without a database: `StubDB` tests of `retain_quality` (call order, nothing written when not eligible) and an AST test that retention sits inside the same transaction after `verify_publication`. Behavioural proof: `test_quality_postgres.py` (5 injected failure modes plus validation failure, each asserting the previous dataset and evidence are unchanged).

## 5. Storage representation

`published.quality_evidence` stores **canonical UTF-8 JSON text** (`record text`, 2..1,048,576 bytes), not jsonb, with envelope columns `dataset_version` (unique, FK to `published.dataset` ON DELETE CASCADE), `schema_version`, `inventory_digest`, `evidence_digest`, `recorded_at`, singleton primary key. There is no requirement to query inside the document.
The record is `{schema_version, inventory, evidence}`: the publication's own inventory travels with its evidence. The loader validates size, duplicate keys, strict schema, inventory digest, evidence digest, evidence references, eligibility and exact canonical form, then the API checks the envelope columns and publication identity against the dataset observed in the same snapshot.
**Verified on a throwaway PostgreSQL 16** (pinned image, no network, no published ports, removed afterwards): a 49,631-byte record round-tripped through the API view with identical length and MD5 on both sides; CHECK and FK violations fire as intended.

## 6. Inventory evolution

The API image ships `quality.inventory.json`, generated at build time by `python -m backend.quality_collect` from the same `dbt parse` manifest as the catalog snapshot and validated against it (`check_catalog`). The API never parses dbt or the repository.
Retained evidence is always interpreted with the inventory stored inside its record (`inventory_origin = "publication"`); the shipped inventory (`current_build`) is used only when nothing is retained, to list the declared checks as `unavailable`.
A record with another `schema_version` is `incompatible` (not corrupt); a record that fails validation, eligibility, envelope or identity is `invalid`.

## 7. Migration, rollback and compatibility

Order: `bronze.sql`, `silver.sql`, `gold.sql`, **`quality.sql`** (one transaction, idempotent, additive; it requires `published.dataset`). CI applies it after `gold.sql`. It was applied twice on a fresh throwaway database without error.

| Situation | Behaviour |
| --- | --- |
| Existing deployment, migration not applied | API: `not_installed`, other routes unaffected. New publisher: refuses before building (`infra/quality.sql` message); nothing changes |
| Existing publication (Olist) | Remains valid; no evidence row; API `not_retained`. No republish, no data touched |
| Fresh synthetic installation | `quality.sql` after `gold.sql` |
| Older application against the migrated DB | An older publisher deletes `published.dataset`; the cascade removes evidence, so it still works and the API reports `not_retained`. Older API ignores the new view |
| Failed migration | Single transaction: no partial state |
| Rollback | Owner-run: `DROP VIEW gold.v_quality_evidence; DROP TABLE published.quality_evidence;` The new publisher then refuses until re-applied |
| Restricted API availability | Only the quality routes degrade; analytics and catalog are independent |
| Revision | `warehouse.gold.revision()` itself is unchanged. Because `gold.py` bytes changed, the first publication after this change gets a new definitions revision (and dataset version); existing versions are never rewritten. Also, `contracts/openapi.yaml` catalog example values (`catalog_version`, revision hashes) were regenerated for the same reason |

Collector code (`backend/quality*.py`) is not hashed by `revision()`; evidence therefore carries `schema_version` and the inventory digest.

## 8. Least privilege and Copilot

* `datapilot_api`: SELECT on `gold.v_quality_evidence` only (the view reads the table with owner rights); no access to the table, `published`, `candidate`, `silver`, Bronze; no write. `datapilot_dbt`: SELECT, INSERT, DELETE on the table only (no UPDATE/TRUNCATE/REFERENCES/TRIGGER). `datapilot_loader`: nothing. PUBLIC: nothing (explicit `REVOKE`). Verified by statements on the throwaway database (including cascade and denials); the `test_quality_postgres.py` role tests repeat this with the real logins in CI. Inherited privileges: the API role has no role memberships (asserted).
* Copilot: `infra/copilot_role.sql` and `copilot_operator.py` are untouched and know nothing of the new view; `datapilot_copilot` has column grants on exactly the three existing views, so the fourth view is not readable by it. The operator's attestations enumerate relations/columns the Copilot role can use and require exactly the three views; a static regression test asserts no quality reference and exactly three grants. The disposable-cluster Copilot suites were not re-run (resource policy); they load `gold.sql` only, which is unchanged. The Copilot HTTP suite passes.
* `tests/test_catalog_postgres.py` now expects exactly four view grants for the API role.
* The previous test fixture's missing schema USAGE grant disappeared with the proposal fixture: the acceptance tests use the repository's own role bootstrap, never `DROP SCHEMA`.

## 9. Integrated API

Routes `GET /api/v1/quality`, `/checks`, `/checks/{check_id}`, `/evidence` are registered by `quality_http.attach` (router, like the catalog) in `backend/api.py`; the existing request context, CORS, error handling and `no-store` are reused. A missing/invalid inventory answers 503 on these routes only.
`contracts/openapi.yaml` gets additive generated blocks (`# BEGIN quality paths|schemas`, `Quality*` schemas, regenerate with `python tests/dbt_fixture.py --write-contract`); a test fails on drift, another validates every example against its schema, another proves nothing outside the generated blocks changed.
One restricted `REPEATABLE READ READ ONLY` snapshot (`main.snapshot`) reads the dataset, the view columns and the retained row together (`catalog_http.observation_in` is shared), so evidence can never belong to a different instance than the dataset reported with it. Every response carries `dataset_version` (list, detail, summary, evidence) and `evidence_digest`; separate requests are not one snapshot.
Evidence states: `retained`, `not_retained` (pre-retention publication), `not_installed` (no migration), `unobserved`, `unavailable` (read failure), `invalid` (+`rejection_code`), `incompatible`. Absence, missing migration and corruption are distinct.

## 10. Historical Olist and catalog evidence

The published Olist dataset has no evidence row and none can be reconstructed: `not_retained`; 55 checks `unavailable`; only the 4 runtime observations (3 reporting-view column checks, coverage range) are `passed`/`failed`.
Catalog: `quality.object_claims(evidence, inventory)` (per object: recorded model execution, check outcomes, for the exact publication) is retained and tested; **catalog exposure is deferred** to a later additive change because it needs a new catalog contract field and its own `transformation_execution` semantics. Nothing in `catalog.py` or its evidence tiers changed; no edge is elevated.

## 11. Tests executed

| What | Where | Result |
| --- | --- | --- |
| `tests/test_quality.py` (146 tests: collector, eligibility, strictness, tamper, HTTP, contract, migration/Copilot static checks, publisher glue stub) | Windows host, Python 3.12.x, pytest 9.0.2 | all passed |
| Combined run: `test_quality` + `test_catalog`, `test_catalog_http`, `test_catalog_integration` + `test_copilot_http` + `test_olist` | host | 343 passed, 1 skipped (dbt parity needs dbt) |
| Mutation checks: 14 guards disabled one at a time (batch, bool gates, gate inventory, reconciliation failed/missing, model success, check pass, eligibility in dump, evidence_ref, model coverage, strict mode, stale identity, not-installed, retention wiring) | host | 12 killed by tests; 2 survivors are the `publish()` wiring, covered only by the DB tests/AST test |
| `quality.sql` twice + `gold.sql` re-run + round trip + role/constraint/cascade statements | throwaway `postgres:16-alpine` (pinned digest), `--network none`, 256 MiB, removed | as described above |
| `quality_collect --manifest <real dbt parse manifest> --catalog <catalog snapshot>` | host | 59 checks / 22 models; digest equals fixture inventory |

**Not executed:** `tests/test_quality_postgres.py` (20 tests); the real dbt build; the warehouse/API image builds with the changed Dockerfile; full regression; Copilot cluster suites; `graphify update`. Free RAM was ~2.5 GiB (< 4 GiB floor).

## 12. Remaining acceptance gates (in order)

1. Owner approves pushing the branch; one CI run of the existing workflow (it already applies `quality.sql` and runs `docker compose run --build --rm checks`, which includes `test_quality_postgres.py` with a real `dbt build`). No workflow change beyond the one `quality.sql` line.
2. Review the first real artifacts: if `test_real_dbt_artifacts_match_what_the_collector_assumes` fails, adjust the collector to the real representation (fail-closed until then).
3. Build the `api` and `silver` image targets (Dockerfile changes: collector files in the publisher image, `quality.inventory.json` in the API image) and run the API image offline.
4. Re-run the Copilot disposable-cluster suites once, in the consolidated gate.
5. Owner decisions before any live use: apply `quality.sql` to the active database; the first publication after this change will carry a new revision.

## 13. Frontend consumption guide

1. Call `GET /api/v1/quality`. Branch on `publication.evidence.availability`: `retained` -> show results; `not_retained` -> "published before quality evidence was retained" (do not show pass/fail for the 55 `unavailable` checks); `not_installed` / `unavailable` / `unobserved` / `incompatible` / `invalid` -> show `explanation` (and `rejection_code` for support).
2. Display `coverage.executed / coverage.declared` and `by_status` as counts. There is no score. `unavailable` is never a pass. `failure_rows.sum_of_reported_rows` is rows returned by test queries, not customers or orders.
3. `GET /api/v1/quality/checks` (`dimension`, `status`, `kind`, `object_id`, `page` <= 100, `page_size` <= 100); link `objects[]` to `/api/v1/catalog/objects/{id}`; `GET /api/v1/quality/checks/{check_id}` for the definition and result (`evidence_ref` is the dbt test id).
4. `GET /api/v1/quality/evidence` for identity (`invocation_id`, `dbt_version`, `generated_at`), the 22 model executions and per-file reconciliation counts; `identity: null` means nothing retained.
5. Every response has `dataset_version` and `evidence_digest`. If either differs between two responses, refetch. `inventory_origin = "publication"` means the check list is the one that produced the evidence.

## 14. DP-06B-F corrections

* **Trusted expected inventory.** `warehouse/quality_inventory.json` (generated at development time from the pinned dbt manifest by `python -m backend.quality_collect --manifest M --catalog C --out warehouse/quality_inventory.json`, shipped in the publisher image) is the approved check and model list. `quality_collect.prepare(..., expected)` validates evidence against it, never against the artifacts being validated, so removing a test or model from BOTH `manifest.json` and `run_results.json`, or substituting another identity, is refused (`inventory_mismatch`/`manifest`). The count is not hardcoded. Evolving the project means regenerating that file; `test_packaged_inventory_matches_a_real_dbt_parse` (runs in the CI checks image, where dbt is installed) fails when it drifts from a real `dbt parse`. Retained records keep the inventory they were produced with, so history stays interpretable.
* **Bounded reads.** `quality_collect.read_bounded` reads at most limit+1 bytes and rejects oversized artifacts before parsing; `publish` uses it for both files (tested, including that no unbounded `read()` happens).
* **CI coverage.** `bronze.yml` already runs the whole `checks` suite against the real database with real dbt; `test_quality_postgres.py` has no skip markers. The checks step now prints skips (`-rs`) and fails if any quality, catalog, gold or dbt test skipped; it does not run the `DP05_ISOLATED` Copilot operational scenarios. A new step installs `copilot_role.sql` last and runs `tests/copilot_quality_boundary.sql`: the Copilot role holds no privilege on `published.quality_evidence` or `gold.v_quality_evidence`, no `published`/`candidate` schema access, and reads exactly the three approved relations. Verified locally on a throwaway PostgreSQL 16 (pass; a negative control granting `published` USAGE makes it fail). Job timeout raised from 10 to 20 minutes (previous runs took 2.7 to 4.8 minutes; the added real dbt builds are expected to be a few minutes); no paid resource.
