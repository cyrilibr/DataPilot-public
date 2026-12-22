# DataPilot documentation

Start with the [synthetic quick demo](../README.md#try-the-seven-workspaces), the [product gallery](gallery/README.md) or the [full-stack installation guide](INSTALL.md).

| Topic | Where to start |
| --- | --- |
| System architecture | [Architecture diagrams](ARCHITECTURE_DIAGRAMS.md), [original design and rationale](ARCHITECTURE.md) |
| Warehouse | [Dimensional model](DATA_MODEL.md), [Bronze ingestion](BACKEND_BRONZE.md), [Silver transformations](BACKEND_SILVER.md), [Gold publication](BACKEND_GOLD.md) |
| Retail metrics | [Definitions, eligibility and denominators](METRICS.md) |
| API | [Contract guide](API_CONTRACT.md), [OpenAPI source](../contracts/openapi.yaml), [Analytics API](BACKEND_API.md), [Operations API](DP06E_OPERATIONS_API.md) |
| Forecasting | [Lab methods and results](FORECASTING_LAB.md), [frozen protocol](LAB_PROTOCOL.md), [artifact and API contract](FORECASTING_LAB_API.md) |
| Data quality and governance | [Quality evidence and access boundaries](ARCHITECTURE_DIAGRAMS.md#d-governance-and-api-access-boundaries), [release evidence](ENGINEERING_EVIDENCE.md) |
| Pipeline and monitoring | [Publication and orchestration diagram](ARCHITECTURE_DIAGRAMS.md#b-warehouse-publication-and-pipeline-orchestration), [pipeline mechanics](DP06D.md), [Monitoring](DP06D_MONITORING.md) |
| Tests and CI | [Engineering evidence](ENGINEERING_EVIDENCE.md), [local frontend and contract tests](../frontend/README.md), [frontend workflow](../.github/workflows/frontend-ci.yml), [warehouse and API workflow](../.github/workflows/bronze.yml) |
| Offline demo | [Single-file build](OFFLINE_DEMO.md), [verification report](offline-demo/VERIFICATION.md) |
| Release | [V1.0.0 record and limitations](RELEASE_RECORD_V1.md), [qualification checklist](RELEASE.md) |

| Directory | Contents |
| --- | --- |
| [frontend/](../frontend/) | React workspaces, synthetic fixtures, API client and frontend tests |
| [backend/](../backend/) | FastAPI routes and governed access to Gold and retained evidence |
| [warehouse/](../warehouse/) | Bronze loader, dbt models, atomic Gold publisher and pipeline supervisor |
| [lab/](../lab/) | Historical evaluator, frozen runtime and artifact publisher |
| [infra/](../infra/) | Docker, Compose overlays and PostgreSQL initialization SQL |
| [contracts/](../contracts/) | OpenAPI and artifact schemas |
| [tests/](../tests/), [tools/](../tools/) | Integration suites, static checks and release provenance tooling |
| [docs/](.) | Current guides, approved gallery and milestone references |

## Milestone records

These pages retain earlier contracts, decisions and qualification procedures. Use [INSTALL.md](INSTALL.md) for current commands and [the V1.0.0 release record](RELEASE_RECORD_V1.md) for the final qualification.

| Area | Historical references |
| --- | --- |
| Project scope | [Original brief](PROJECT.md), [issue roadmap](ROADMAP.md) |
| Copilot | [Deterministic design](DP05A_COPILOT.md), [security policy](DP05A_SECURITY.md), [evaluation](DP05A_EVALUATION.md), [synthetic candidate](DP05B_CANDIDATE.md) |
| Quality and Catalog | [Quality design](DP06B.md), [quality integration](DP06B_INTEGRATION.md), [Catalog evidence](DP06C_ACCEPTANCE.md) |
| Operations | [Orchestration acceptance](DP06D_ACCEPTANCE.md), [Monitoring acceptance design](DP06D_MONITORING_ACCEPTANCE.md) |

Keep the API and frontend on loopback. Report suspected security or privacy issues to the maintainer privately when a contact channel is available. Share the affected version and a sanitized description without credentials, private logs, dataset rows or generated artifacts.
