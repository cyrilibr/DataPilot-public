# Architecture diagrams

Four diagrams of DataPilot V1.0.0, each checked against the code at the release commit `9314a3f`. They show what exists and runs in V1. Anything optional, opt-in or limited to a test project is labelled as such. The design rationale is in [ARCHITECTURE.md](ARCHITECTURE.md), which also contains forward-looking design notes that V1 does not implement.

| Diagram | Question it answers |
| --- | --- |
| [A. End-to-end system](#a-end-to-end-system-architecture) | What are the parts and how does data move? |
| [B. Publication and orchestration](#b-warehouse-publication-and-pipeline-orchestration) | How does an archive become a published snapshot, and what happens on failure? |
| [C. Forecasting Lab lifecycle](#c-forecasting-lab-lifecycle) | How is a forecast evaluation produced, validated and shown? |
| [D. Governance and access boundaries](#d-governance-and-api-access-boundaries) | Who can read or write what? |

## A. End-to-end system architecture

The overview diagram is in the [README](../README.md#architecture): Olist archive, pipeline, Bronze, dbt Silver and Gold, published snapshot, approved views, the read-only API, the Forecasting Lab with its publisher and artifact, and the React frontend. Diagrams B to D expand it.

Facts shared by every diagram:

- PostgreSQL runs on an internal Compose network with no host port. Only the API publishes a port, on `127.0.0.1:8000`. The frontend is served on `127.0.0.1:5173`.
- The browser talks only to the API. Cross-origin access allows `GET` from two origins (`http://localhost:5173`, `http://127.0.0.1:5173`) with credentials off.
- The Olist archive stays outside the repository and is mounted read-only.
- The frontend has two build-time modes. Mock mode uses synthetic fixtures and sends no request. Real mode calls the API and never falls back to fixtures.

## B. Warehouse publication and pipeline orchestration

`python -m warehouse.pipeline run` (container service `pipeline`) drives the frozen `ingest` and `gold.publish` functions in supervised child processes. The ledger, not the process, decides every outcome.

```mermaid
flowchart TB
  S(["pipeline run --archive --source"]) --> A["Admission checks<br/>distinct credentials, bounded timeouts,<br/>no ambient libpq settings,<br/>must be PID 1 of its container"]
  A -- "invalid" --> E2["exit 2: usage or configuration"]
  A --> LK{"Global advisory lock<br/>free?"}
  LK -- "no" --> E3["exit 3: busy"]
  LK -- "yes" --> R["Create run in the ledger<br/>archive SHA-256, Gold revision, target version"]
  R --> IN["Ingest stage<br/>child process, loader credential only"]
  IN --> INX["Check exact nine CSV names and headers<br/>COPY into Bronze in one transaction<br/>recheck the ZIP hash before commit"]
  INX -- "loaded, or already_loaded for the same SHA-256" --> PB["Publish stage<br/>child process, dbt credential only"]
  PB --> DBT["dbt build into the candidate schema<br/>Silver + Gold models,<br/>59 inventoried checks"]
  DBT --> TX{"One transaction"}
  subgraph TXN["Inside the publication transaction"]
    direction TB
    T1["replace_snapshot<br/>all expected models built and passed,<br/>build fenced to this invocation"] --> T2["copy candidate to published"]
    T2 --> T3["verify_publication<br/>gap-free dates, eligibility and value checks,<br/>category GMV reconciles to daily GMV"]
    T3 --> T4["retain_quality<br/>evidence must be eligible and reload identically"]
    T4 --> T5["Publication fence trigger, deferred to COMMIT<br/>attributes the publication to its run,<br/>rejects identity mismatch or missing evidence"]
  end
  TX --> T1
  T5 -- "commit" --> OK["Published snapshot<br/>dataset version = source-SHA256-revision"]
  T1 -- "any failure" --> RB["Rollback<br/>previous snapshot stays visible"]
  T3 -- "any failure" --> RB
  T4 -- "any failure" --> RB
  T5 -- "fence rejects" --> RB
  PB -- "dataset version already published" --> AC["Outcome: already_current"]
  IN -- "classified failure" --> RT{"Retryable?<br/>db_unavailable or lock_busy only"}
  PB -- "classified failure" --> RT
  RB --> RT
  RT -- "yes, within 3 ingest or 2 publish attempts" --> IN
  RT -- "no" --> FL["Run failed with a closed-vocabulary error class"]
  OK --> LED[("Ledger<br/>runs, stage attempts, publications")]
  AC --> LED
  FL --> LED
  OK --> QE[("Quality evidence<br/>stored with the dataset")]
  LED -- "gold.v_pipeline_* views" --> OPS["Operations API, opt-in<br/>Engineering and Monitoring workspaces"]
  QE -- "gold.v_quality_evidence" --> QAPI["Quality API<br/>Quality Center"]
```

What the code guarantees, and where:

| Claim | Where |
| --- | --- |
| One orchestrator at a time, and a per-run lock | Advisory locks `GLOBAL_KEY` and `RUN_KEY` in `warehouse/pipeline.py` |
| Each child holds only its own credential | `stage_env` in `warehouse/pipeline.py`, and the Compose override `infra/compose.pipeline.yaml` (non-root, read-only root filesystem, no capabilities) |
| Retries only for `db_unavailable` and `lock_busy`, at most 3 ingest and 2 publish attempts | `RETRYABLE`, `MAX_ATTEMPTS` in `warehouse/pipeline.py`, enforced again in `infra/pipeline.sql` |
| Publish is one transaction that either commits everything or nothing | `publish` in `warehouse/gold.py` |
| Readers on an older snapshot are not disturbed during replacement | `replace_snapshot` uses `DELETE`/`INSERT`, which keeps rows visible to older MVCC snapshots |
| A committed publication wins over any later cancel or error | `end_publish`, `request_cancel` and `ZPL05` in `warehouse/pipeline.py` and `infra/pipeline.sql` (exit code 9, too late to cancel) |

Limits to keep in mind: the publication fence is a constraint trigger on `published.dataset`, deferred to commit. It can veto a publication made through the orchestrator (identity mismatch, missing evidence) and attributes a successful one to its run. A publication made by hand is unaffected and stays unattributed. A database owner or superuser can bypass the fence ([DP06D.md](DP06D.md)). No test kills the pipeline while the publication transaction is open.

## C. Forecasting Lab lifecycle

The Lab runs offline, as one-off containers. The API never trains and never imports ML libraries. It serves a validated artifact.

```mermaid
flowchart TB
  G[("Gold<br/>weekly all-status order arrivals<br/>110 interior Monday weeks on Olist")] --> SC["Series checks<br/>one row per day, no gaps,<br/>zeros kept, boundary weeks excluded"]
  SC --> PR["Frozen protocol<br/>lab/protocol.json,<br/>committed before any comparison"]
  PR --> CV["Rolling origin<br/>9 blocks of 8 weeks,<br/>training prefixes 30 to 94 weeks"]
  CV --> MD["7 models<br/>naive, mean4, ses, holt,<br/>arima, xgboost, lightgbm<br/>tuning on earlier inner blocks only"]
  MD --> VAL["Validation split<br/>72 scored weeks,<br/>selection by pooled MAE"]
  MD --> TAIL["Exploratory tail split<br/>final 8 weeks,<br/>never used to select, tune or calibrate"]
  MD --> SENS["Sensitivity<br/>leave one fold out of scoring"]
  VAL --> RP["Report JSON<br/>metrics, intervals, diagnostics,<br/>manifest: Python, packages, settings, evaluator revision"]
  TAIL --> RP
  SENS --> RP
  RP --> PUB["lab-publisher<br/>JSON schema and cross-field checks,<br/>manifest equals frozen provenance,<br/>Gold identity equals the current release"]
  PUB -- "any mismatch" --> KEEP["Rejected, previous artifact kept"]
  PUB -- "valid, under an exclusive lock" --> ART[("artifacts/forecasting-lab/current.json<br/>1 comparison + 14 backtests<br/>atomic replace")]
  ART --> API["API, read-only mount<br/>per request: compare dataset version, source<br/>and coverage with gold.v_dataset<br/>in one repeatable-read snapshot"]
  API -- "match" --> UI["Forecasting Lab workspace<br/>labelled historical evaluation only"]
  API -- "missing, stale or invalid: 503" --> UN["Workspace shows no publication"]
```

Notes:

- **Seven models, two splits.** `naive`, `mean4`, `ses`, `holt`, `arima`, `xgboost`, `lightgbm`, each on `validation` and `exploratory_tail`, give the 14 backtests the artifact must contain.
- **The tail is not a holdout for selection.** V1 of the benchmark (`docs/FORECASTING.md`) used a final holdout of eight weeks. V2 keeps the same eight weeks as an exploratory tail and freezes selection before scoring it.
- **Frozen reproducibility.** The evaluator runs in its own image with pinned packages, separate from the API runtime. The publisher compares the report manifest, field by field, with `lab/v2_provenance.json`.
- **Staleness is explicit.** Publishing a new Gold release makes the artifact stale and both routes answer 503 until a new report is published.
- Source: [FORECASTING_LAB.md](FORECASTING_LAB.md), [LAB_PROTOCOL.md](LAB_PROTOCOL.md), [FORECASTING_LAB_API.md](FORECASTING_LAB_API.md), `lab/`, `backend/lab_artifact.py`.

## D. Governance and API access boundaries

```mermaid
flowchart LR
  subgraph ROLES["Database roles"]
    LD["datapilot_loader<br/>insert raw records and batch metadata<br/>cannot read raw records"]
    DB["datapilot_dbt<br/>read Bronze, build candidate and published"]
    PP["datapilot_pipeline<br/>writes the ledger by column-level grants,<br/>reads batch, dataset and evidence identity,<br/>cannot write publications"]
    AP["datapilot_api<br/>read-only by default, 2 s statement timeout"]
  end
  subgraph SCH["PostgreSQL schemas"]
    BR[("bronze")]
    CA[("candidate")]
    PB[("published")]
    LG[("pipeline ledger")]
    VW["gold views<br/>v_dataset, v_daily_kpis,<br/>v_daily_category_sales,<br/>v_quality_evidence,<br/>v_pipeline_runs, v_pipeline_attempts,<br/>v_pipeline_status"]
  end
  LD -- "INSERT" --> BR
  DB -- "SELECT" --> BR
  DB --> CA
  DB -- "INSERT, DELETE" --> PB
  PP --> LG
  PB --> VW
  LG --> VW
  AP -- "SELECT on these views only" --> VW
  AP -. "no privilege" .-> BR
  AP -. "no privilege" .-> PB
  AP -. "no privilege" .-> LG
  VW --> API["FastAPI, 127.0.0.1:8000<br/>GET routes, request validation,<br/>strict response contract"]
  CAT["Build-time catalog snapshot<br/>and quality inventory<br/>inside the API image"] --> API
  API --> BRW["Browser, allowlisted origins<br/>GET only, no credentials"]
  OPS["Operations routes<br/>off unless OPERATIONS_API=enabled,<br/>exactly one allowed Origin required"] --- API
  subgraph CPL["Copilot: disposable synthetic test project only"]
    direction TB
    Q["Question"] --> PL["Deterministic planner<br/>closed plan shapes, no LLM"]
    PL --> RG["Closed registry<br/>of fixed statements"]
    RG --> GD["guard-1<br/>SQLGlot parse of the exact bytes,<br/>approved views and columns only"]
    GD --> EX["Executor<br/>read-only repeatable-read transaction,<br/>2 s timeout, 100 rows maximum"]
    EX --> EV["Answer with executed query,<br/>view names, snapshot and truncation evidence"]
  end
  CR["datapilot_copilot<br/>column-level SELECT on the three reporting views"] --> EX
  VW --> CR
  STOCK["Stock API: route mounted,<br/>no executor configured,<br/>requests refused as unavailable"] -.- API
```

Boundaries, and how each is proven:

| Boundary | Enforcement | Proof |
| --- | --- | --- |
| The API role reads views, never base tables or the ledger | Grants in `infra/gold.sql`, `infra/quality.sql`, `infra/pipeline_monitor.sql`. Absence of every other privilege is the control | `tests/pipeline_monitor_boundary.sql`, `tests/pipeline_boundary.sql`, run in backend CI |
| Loader cannot read raw records or delete | Column-level grants in `infra/bronze.sql` | `tests/test_bronze.py` (allowed and denied privileges) |
| Copilot sees only approved columns of three views | `infra/copilot_role.sql` (column-level `SELECT`, `NOLOGIN`, connection limit 2, timeouts) | `tests/copilot_quality_boundary.sql` and `tests/test_copilot_postgres.py`, in the disposable project |
| Copilot SQL is never caller-supplied | Closed registry (`backend/copilot_sql.py`) and byte-exact guard (`backend/copilot_guard.py`) | `tests/test_copilot_guard.py`, `tests/test_copilot.py` |
| Operations is off by default | `OPERATIONS_API` read once at startup. Without the override the routes return 404 | Release rehearsal check 10 |
| The frontend cannot trust a malformed response | Runtime validators in `frontend/src/api/*validate.ts`, parity-tested against the contract | 43 contract-parity tests in frontend CI |

Run the unauthenticated API on loopback for one trusted user. Host and Origin filtering only limits local request origins. The [V1 install path](INSTALL.md) leaves the Copilot database role unconfigured, and [live Copilot is disabled](RELEASE_RECORD_V1.md#known-limitations).
