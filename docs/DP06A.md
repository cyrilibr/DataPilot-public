# DP-06A Metadata, provenance and lineage

Status: **superseded where it differs by `docs/DP06A_INTEGRATION.md`** (routes are now integrated and `contracts/openapi.yaml` is the contract; `docs/DP06A.openapi.json` no longer exists). Originally: implemented and tested locally as an uncommitted diff on `feat/backend` (base `4bc2a47`), corrected by DP-06A-R (see `docs/DP06A_R.md`, which supersedes this file wherever they differ). Awaiting owner review. No route is registered in the production application, `contracts/openapi.yaml` is unchanged, no database privilege or data changed.

## What exists

| File | Role |
| --- | --- |
| `backend/catalog_build.py` | Build time: inspects the repository and writes the canonical snapshot (`python -m backend.catalog_build --out PATH`). Holds the only hand-written metadata (`CURATED`, `LOGICAL_KEYS`). |
| `backend/catalog.py` | Runtime: typed catalog, validation, snapshot loader, lineage queries, publication evidence. Pure; imports no repository reader. |
| `backend/catalog_http.py` | Proposed HTTP surface on an **isolated** FastAPI app, plus `observe_snapshot` (existing `main.snapshot()` read path). |
| `contracts/openapi.yaml` (catalog blocks) | Integrated contract, generated from the implementation (replaces the proposal file). |
| `tests/test_catalog.py`, `tests/test_catalog_http.py`, `tests/test_catalog_postgres.py` | Portable tests and the API-role database tests. |
| `.dockerignore`, `infra/warehouse.Dockerfile` | Test-image and snapshot-stage changes (see CI note). |

Everything is derived from existing sources: `warehouse/dbt/models/**` (`ref`, `source`, `records` macro, one literal-dictionary loop), `schema.yml`, `infra/bronze.sql`, `infra/gold.sql` (tables, primary keys, views), `warehouse/olist.py`, `warehouse/ingest.py`, `warehouse/gold.py` (`MODELS`, publisher statements), `backend/copilot_catalog.py` (approved view projections and metrics), `contracts/openapi.yaml` (which fields each endpoint exposes) and `docs/METRICS.md` (labels and formula text). The only hand-written metadata is one table of descriptions and grains plus twelve documented keys in `catalog_build.py` (`CURATED`, `LOGICAL_KEYS`); tests tie keys to dbt uniqueness tests and DDL primary keys and fail on an uncovered object.

## Evidence model

Static tiers, produced from the repository: `documented` (prose only) < `declared` (dbt ref/source, schema.yml, DDL, approved contract) < `source_inspected` (SQL or code reading; not proof of execution). Publication tiers exist only in `publication_evidence`, from an injected observation: `observed` (seen through the API role) and `verified`, which means only that the hashed definitions revision recorded in the dataset version equals the checkout's. The static catalog never contains `observed` or `verified`; `validate` enforces this. Nothing in this system establishes that transformations executed for a publication.

Publication identity reuses `dataset_version = <source>-<archive sha256>-<definitions revision>`; the prefix must equal the observed `source`. `source_revision()` is a canonical-LF mirror of `warehouse.gold.revision()` (`infra/gold.sql` plays `warehouse/gold.sql`); parity for LF content is a test. Claims per publication:

| Claim | Status rule |
| --- | --- |
| `dataset_identity` | `observed` when `gold.v_dataset` was read; else `unavailable`. |
| `identity_consistency` | `observed` when the version is well formed and its source prefix equals the observed source; else `not_established` (or `unavailable`). |
| `definitions_revision_correspondence` | `verified` if the version's revision equals the checkout revision; `not_established` if it differs; `unavailable` when identity is malformed, mismatched or not observed. |
| `reporting_view_columns` | `observed` with the count of views whose columns equal the catalog; `unavailable` without an observation. |
| `transformation_execution` | Always `not_established`. |
| `publisher_gate` | `source_inspected` (read in `warehouse/gold.py`, not observed). |

## Inventory (measured from `build_catalog()`)

50 objects, 79 edges, 0 unresolved references. Catalog version `e5854a67…`, checkout revision `4b0f6ba6…` (both change when inputs change).

| Layer | Type | Count |
| --- | --- | --- |
| source | source CSV file | 9 |
| bronze | table | 3 |
| silver | dbt model | 13 |
| gold | dbt model | 9 |
| gold | release table (`published.dataset`) | 1 |
| reporting | approved view | 3 |
| metric | KPI metric | 12 |

Metadata coverage: grain 50/50 and description 50/50 (all documented); over the 38 non-metric objects, keys 28 (6 `primary_key_constraint` and 8 `tested_unique`, both declared; 14 `logical`: 12 documented and 2 inherited by views), 10 explicitly unavailable (9 source CSVs, `v_dataset`); columns: 18 complete (DDL or view), 10 tested-columns-only (dbt tests are the only declaration), 10 unavailable (`gold.dim_*`, `gold.fct_*`, 3 Silver diagnostics). Each object lists its unavailable facets. Eight declared referential relationships (dbt `relationships` tests and Bronze foreign keys) are recorded per object and are deliberately not lineage edges.

## Lineage evidence matrix

| Edge kind | Count | Tier | Basis | Establishes | Does not establish |
| --- | --- | --- | --- | --- | --- |
| `ingest` | 18 | source_inspected | `warehouse/olist.py` file list; `INSERT INTO bronze.files` and `COPY bronze.records` in `ingest.py` | Each of 9 files feeds the ledger and records | That a given batch loaded |
| `transform` | 43 | declared | `ref()`, `source()`, the `records('<file>')` macro (edge detail names the file) and the `reconciliation` dictionary loop | Model dependency in the dbt DAG | That the model ran against the current publication |
| `release` | 2 | declared / source_inspected | FK to `bronze.batches` in `gold.sql`; publisher `INSERT … FROM published.dim_date` | Release row derives from the batch and calendar | Row contents |
| `serve` | 3 | source_inspected | View DDL reads `published.<x>`; `MODELS` shows the publisher copies it | View reads the published Gold table | Row counts or freshness |
| `metric_input` | 13 | declared | Approved metric catalog columns, present in the view | Which view columns feed a metric (`gmv_brl` has a KPI and a category input) | Column-level lineage inside the view |

dbt singular tests under `warehouse/dbt/tests` are not nodes; linking them as verification evidence is a DP-06B item. Declared edges come from the restricted grammar in `docs/DP06A_R.md`; an offline `dbt parse` manifest is cross-checked for equality where dbt exists (43 of 43 pairs agree). `run_results.json` lives in ephemeral container storage, so no execution evidence exists. Anything not resolvable goes to `unresolved`, creates no edge and fails strict generation; negative and mutation tests cover each. Dependencies carry `dependency: static|conditional`; none is conditional today.

## Metric provenance

Provenance describes where a metric comes from; it computes nothing. Semantics (unit, multiplier, divisor, definition) are copied from the approved catalog and tested for equality; the documented formula is the verbatim `docs/METRICS.md` row. Null handling and rounding follow the documented rules (ratios null at zero denominator; counts are never rounded). There is no revenue, profit or repeat-buyer metric, and `unavailable` says why.

| Metric | Label (METRICS.md) | Unit | Inputs | API operations |
| --- | --- | --- | --- | --- |
| `orders_placed` | Orders placed | orders | v_daily_kpis.orders_placed | getSummary, getTimeseries |
| `delivered_orders` | Delivered orders | orders | v_daily_kpis.delivered_orders | getSummary, getTimeseries |
| `merchandise_orders` | Delivered orders with items | orders | v_daily_kpis.merchandise_orders | getSummary, getTimeseries |
| `canceled_orders` | Canceled orders | orders | v_daily_kpis.canceled_orders | getSummary, getTimeseries |
| `gmv_brl` | Delivered merchandise GMV | BRL | v_daily_kpis.gmv_brl; v_daily_category_sales.gmv_brl (category) | + getCategories |
| `freight_brl` | Delivered freight | BRL | v_daily_kpis.freight_brl | getSummary, getTimeseries |
| `aov_brl` | Average delivered merchandise value | BRL | gmv_brl ÷ merchandise_orders | getSummary, getTimeseries |
| `cancellation_rate_pct` | Cancellation rate | percent | canceled_orders × 100 ÷ orders_placed | getSummary, getTimeseries |
| `avg_delivery_hours` | Average delivery time | hours | delivery_seconds ÷ delivery_time_orders ÷ 3600 | getSummary, getTimeseries |
| `on_time_rate_pct` | On-time delivery | percent | on_time_orders × 100 ÷ on_time_eligible_orders | getSummary, getTimeseries |
| `avg_review_score` | Average review score | score | review_score_sum ÷ reviewed_orders | getSummary, getTimeseries |
| `items_sold` | Delivered items and GMV | items | v_daily_category_sales.items_sold | getCategories |

## API (integrated by DP-06A-I; see that document)

Four GET operations under `/api/v1/catalog`, same conventions as the approved API (loopback CORS GET only, strict query validation, duplicate parameters rejected, `X-Request-ID`, `Cache-Control: no-store`, error envelope `{error:{code,message,request_id}}`). Schemas and examples: the catalog blocks of `contracts/openapi.yaml`.

| Operation | Route | Parameters | Bound |
| --- | --- | --- | --- |
| `getCatalog` | `/api/v1/catalog` | none | Counts, evidence legend, unavailable facets, publication evidence. |
| `listCatalogObjects` | `/api/v1/catalog/objects` | `layer`, `type`, `page` 1–1000, `page_size` 1–100 (default 50) | ≤ 100 items. |
| `getCatalogObject` | `/api/v1/catalog/objects/{object_id}` | none | One object, direct neighbours, publication state. |
| `getCatalogLineage` | `/api/v1/catalog/lineage` | `object_id`, `direction` upstream\|downstream\|both, `depth` 1–10 (default 3) | ≤ 200 nodes (`truncated` flag); no `object_id` returns the whole graph (50 nodes, 79 edges, about 28 KB). |

Error decisions for the owner: the approved `Error` code enum is closed (`VALIDATION_ERROR`, `INTERNAL_ERROR`, `DATA_UNAVAILABLE`). The proposal needs `NOT_FOUND` (404, well-formed unknown id) and `METHOD_NOT_ALLOWED` (405). It defines its own error schema rather than altering the approved one. `DATA_UNAVAILABLE` is not used: if the warehouse cannot be observed, the static catalog is still served with `publication.state = "not_observed"`.

Wiring a production route needs the catalog inside the API image, which holds no dbt models or `infra/`. DP-06A-R adds the build-time snapshot path (`catalog-snapshot` and `catalog-artifact` Docker stages, `load_snapshot_file`); copying it into the `api` stage and registering routes remain owner decisions.

## Frontend integration guide

- **IDs**: `<layer>.<name>`, layer one of `source|bronze|silver|gold|reporting|metric`, pattern `^(source|bronze|silver|gold|reporting|metric)\.[a-z0-9_]+(\.[a-z0-9]+)?$`, ≤ 100 characters (source files keep their extension, e.g. `source.olist_orders_dataset.csv`). IDs are stable across rebuilds. Edge ID is `<source>-><target>`; `source` is always upstream, so arrows follow data flow.
- **Lineage**: `nodes[].hops` is negative for upstream, positive for downstream, `0` for the focus, `null` for the whole graph. Nodes and edges are sorted by ID. Render directly; no dependency reconstruction. `truncated: true` means the node cap cut the graph. Use `catalog_version` as the cache key and refetch when it changes.
- **Evidence**: show `tier` (`documented`, `declared`, `source_inspected`) on objects and edges, and the legend from `getCatalog.evidence_tiers`. An edge is a declared or inspected dependency, never proof of execution.
- **Missing metadata**: a `null` field or an entry in `unavailable` means "not available", not "empty". `column_coverage` says whether `columns` is complete.
- **Publication**: `publication.claims[].status` is `observed`, `verified`, `source_inspected`, `not_established` or `unavailable`; `verified` is hash correspondence only. Never present any of it as execution. `objects/{id}` carries `publication.dataset_version`/`published_at`; compare across requests, which are not one transactional snapshot. Only reporting views are `observable`; others report `not_observable`.
- **Visibility**: `serving_relation` appears only on the three approved views. No paths, credentials or physical Silver/candidate names are exposed.

## Observations and what each proves

| Observation | Method | Result |
| --- | --- | --- |
| Source inspection | Read files above; `git ls-tree`/`git show` of historical blobs hashed with the publisher algorithm | See below |
| Live Olist publication | One `GET /api/v1/dataset` on the running local API, 2026-12-15 | `published_at` 2026-12-13T10:33:17Z, coverage 2016-09-04 to 2018-10-18 (end exclusive), revision `0def5d72…` |
| Synthetic fixture DB | Read-only `information_schema` and `published.dataset` queries with the bootstrap superuser in the `datapilot-dp01-silver-fixtures` container (not the API role, not the Olist DB) | The 3 views' column names and types equal the catalog, except `default_start` and `default_end` (`date`, typed unavailable in the catalog); version carries the same revision `0def5d72…` |
| Synthetic tests | pytest | See `docs/DP06A_R.md` |

**Finding: the checkout is not the published definitions.** The published revision `0def5d72…` differs from this checkout (`4b0f6ba6…`), so the catalog reports `not_established` against the live publication. Hashing historical git blobs the same way reproduces `0def5d72…` for every commit from `e78cdbd` through `a20bf82` (2026-12-13) and for none after. The only hashed files that changed since are `warehouse/gold.py` and the new `warehouse/gold_validation.py` (commit `5464335`, publication gating code); dbt models, tests, `schema.yml` and `infra/gold.sql` are unchanged. This is source inspection, not verification: the version string does not record a commit.

**Finding: the definitions revision depends on line endings.** `revision()` hashes raw bytes. `warehouse/gold_validation.py` is CRLF in this worktree (committed LF; Git warns `autocrlf`). A publisher image built from this worktree would embed a different revision than a Linux checkout of the same commit. Not fixed here (editing publication code also changes the revision). See `docs/DP06A_R.md` for the line-ending analysis and the unapplied `.gitattributes` proposal.

## Verification

Superseded by `docs/DP06A_R.md` (test counts, Linux image, isolated database run). Original DP-06A results (62 tests) applied to the pre-correction code.

## Outstanding integration checks

- A live Olist observation of `v_daily_kpis` and `v_daily_category_sales` with the API role (the live Olist stack was not touched).
- The owner's own `docker compose run --build --rm checks` with the final Dockerfile.

## Limitations

- Static metadata for Silver models is the only source for columns of three diagnostics and the Gold dimensions and facts; `gold.dim_*`/`fct_*` have no declared column list in the repository (`LIKE candidate.*`).
- Extraction is a restricted grammar, not a dbt parser; unsupported constructs are unresolved and fail strict generation.
- Curated descriptions and grains are documented, not machine-verified.
- Regenerate the proposal after any change to the catalog or HTTP models: `python -m backend.catalog_http --write-contract`; a test fails on drift.
- **CI note**: the `checks` image previously lacked `infra/`, `docs/METRICS.md` and the proposal file, so the new tests would fail there. `.dockerignore` and the `checks` stage of `infra/warehouse.Dockerfile` now include `infra/bronze.sql`, `infra/gold.sql`, `docs/METRICS.md`, and the file adds the `catalog-snapshot` and `catalog-artifact` stages. Neither file is hashed by `revision()`; dataset versions are unaffected. This is a CI configuration change for owner review.

## Gaps for DP-06B and owner decisions

1. Approve or amend the route and error-code proposal; choose snapshot-versus-source wiring for the production image.
2. Adopt (or reject) the proposed `.gitattributes`; record the commit in the dataset version if source-to-publication claims are to be verifiable.
3. Retain dbt `manifest.json` and `run_results.json` at publication, which would upgrade edges and objects to execution evidence and enable per-model status.
4. Link dbt singular tests (the six that gate `replace_snapshot`) to objects as verification evidence.
5. Declare Gold dimension and fact columns (schema.yml) so column coverage is complete; decide whether column-level lineage is worth a SQL parser.
6. Data Quality Center, reconciliation evidence and freshness can attach to the same object IDs; do not pre-build them.
