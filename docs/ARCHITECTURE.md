# DataPilot architecture

> **Historical design baseline (DP-001).** This page records the original design. V1.0.0 implements the Bronze, Silver and Gold pipeline, the typed API, the trust boundaries and the weekly forecasting work described here. It does **not** implement the "AI provider architecture" section (no Ollama, free-cloud or paid provider adapter exists, and no LLM is called), Airflow or Power BI. What V1 actually does is in the [README](../README.md) and [ARCHITECTURE_DIAGRAMS.md](ARCHITECTURE_DIAGRAMS.md).

DP-001 design for an internship portfolio in analytics, data engineering, data science and AI engineering. The first release is a reproducible historical retail dashboard with traceable definitions and a typed API. See [data model](DATA_MODEL.md), [metrics](METRICS.md), [API guide](API_CONTRACT.md) and [roadmap](ROADMAP.md).

```mermaid
flowchart LR
  CSV[Local Olist archive] --> ING[Python batch loader]
  ING --> B[(PostgreSQL Bronze)]
  B --> S[(dbt Silver)]
  S --> G[(dbt Gold)]
  G --> API[FastAPI v1]
  API --> WEB[React and TypeScript]
```

| Boundary | Ownership and runtime |
| --- | --- |
| `warehouse/` | Python 3.12 loader and dbt Core with the PostgreSQL adapter. Bronze preserves source rows, Silver types and validates records, Gold exposes dimensional facts and approved reporting views. |
| `backend/` | FastAPI validates requests, executes fixed parameterized SQL against approved Gold views and serializes responses. This layer owns transport behavior. dbt and the metrics spec own metric semantics. |
| `frontend/` | React and TypeScript consume the OpenAPI contract. Develop with synthetic fixtures locally and switch the API base URL for integration. |
| `infra/`, `tests/` | Docker Compose runs PostgreSQL, the batch jobs, API and web app locally. Pytest and dbt verify deterministic fixtures. GitHub Actions checks code, contract compatibility and the fixture pipeline without the Olist archive or secrets. |

Use a single PostgreSQL instance and batch refreshes for v1. Pin dependency versions and container images in their implementation milestones. Keep the licensed ZIP outside the repository and mount it read-only when needed. Use synthetic data for CI and clearly label synthetic builds in the UI. Supply placeholder-only `.env.example` during bootstrap.

## Publication and failure handling

A dataset snapshot is the archive SHA-256 plus a model revision that changes whenever published data, coverage or definitions change. The loader computes the hash locally, verifies headers and records batch identity, row counts, status and source provenance. A database lock allows one publisher. Load each file transactionally under its batch ID, build dbt models in isolated staging schemas, and run tests before switching public Gold views and release metadata in one transaction. Retry an identical snapshot without duplicating rows. On failure retain the previous release, preserve bounded diagnostics and report source file and record number without logging row content. Requests use a single read-only consistent snapshot for data and metadata. Compare dataset versions across independent requests.

Expose batch status, row and exclusion counts, dbt test results and publication time to operators. Log request IDs, route, duration and status. Keep SQL text, source rows and credentials out of responses and routine logs. A completed publication is historical coverage, not live data freshness.

## Trust boundaries

- Bind the MVP to loopback. Keep PostgreSQL on the private Compose network. Allow only explicit local frontend origins and GET across origins, with CORS credentials disabled. Before non-loopback access, require HTTPS and authenticated, authorized access at the gateway.
- Use separate loader, dbt and API credentials. Grant the API role schema usage and SELECT on the named Gold reporting views only. Revoke inherited broad grants and temporary-table privileges. Use read-only transactions, a 2-second query timeout and the limits in the API contract.
- Bind all filter values and choose grouping from fixed server-side templates. Restrict results to aggregates, coverage and category labels. Keep opaque source IDs, review text, exact location, PostgreSQL errors and credentials out of the browser and public artifacts.
- CI tests role privileges, malicious filter rejection, date and pagination limits, correctness and empty responses. Use the same aggregate contract in the frontend fixtures.

## Later milestones

- Forecast weekly purchase-time order arrivals, which count orders as placed regardless of final status. Use completed interior weeks, lagged inputs available at prediction time, a last-week naive baseline, rolling-origin validation, a final chronological holdout, MAE and WAPE when actual volume is positive. Fit transformations on training folds only. Omit delivery, approval, final status, payment and review fields as features because historical availability cannot be proven from the snapshot. Report cutoff, horizon, coverage and backtest results.
- The guarded text-to-SQL service uses a separate SELECT-only role scoped to an even smaller approved Gold view list. Ground requests in an explicit schema catalog. Parse and validate exactly one PostgreSQL SELECT before execution, resolving every relation and allowing only approved columns, functions and query forms. Reject writes, DDL, side-effecting calls, system objects, locking, SELECT INTO, unsafe constructs and multiple statements. Run in a read-only transaction with a 2-second statement timeout and a maximum of 100 returned rows. Include evidence with executed query, view names, snapshot version and result/truncation details. Fail closed and test rejection cases with deterministic offline fixtures. Live providers require owner approval.
- Add Airflow only after the manual batch is idempotent and needs scheduling. Add Power BI once Gold and definitions are stable using read-only approved aggregates. Keep multi-tenancy, billing, arbitrary uploads and automated deployments outside the MVP.

## AI provider architecture

- Use a provider-independent interface shared by all inference providers.
- Local Ollama inference is the default and requires no external AI API.
- Support optional free cloud providers within their configured quotas.
- Support optional paid OpenAI, Anthropic and Gemini APIs through user-provided credentials.
- Paid providers and paid fallback are disabled by default.
- Never send data to external providers without explicit authorization.
- Keep provider credentials server-side and out of Git and logs.
- Apply identical SQL validation and database restrictions to every provider.
- Evaluate providers using correctness, latency, reliability and inference cost.
- Include deterministic offline fixtures for automated testing.
- Require no additional spending for the complete local application.
- Cloud hosting and paid APIs are optional enhancements, not MVP dependencies.

