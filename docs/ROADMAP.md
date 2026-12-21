# DataPilot roadmap

| Issue | Scope and acceptance gate |
| --- | --- |
| DP-001 | Architecture and API contract. Verify Olist source, license and archive headers. Specify the dimensional model, KPI semantics, security boundaries and OpenAPI v1. Owner reviews the local design commit before implementation. This replaces the original planning entry DP-00. |
| DP-01 | Bootstrap Docker Compose, Python 3.12 and PostgreSQL. Build idempotent ingestion and dbt layers. Prove row counts, uniqueness, referential integrity, denied grants and metric reconciliation with deterministic fixtures. |
| DP-02 | Implement FastAPI analytics with contract parity, Pytest, pagination, custom errors and query limits. Gate on fixture-backed integration tests. |
| DP-03 | Build the React and TypeScript dashboard from approved contract examples in its assigned frontend worktree. Start with synthetic mocks after DP-001 approval, parallel to backend work. Integrate after DP-003. Verify accessible controls, responsive charts and empty/error states. |
| DP-04 | Forecast eligible weekly orders with chronological validation, naive baseline, MAE, WAPE when defined and leakage checks. |
| DP-05 | Add guarded text-to-SQL with approved views, parsed validation, restricted execution, evidence, deterministic rejection tests and offline evaluation. |
| DP-06 | Schedule and monitor validated batches with Airflow if justified, build a Power BI report after Gold stabilizes, and extend GitHub Actions coverage to end-to-end fixtures. Start CI checks alongside the first implementation. |
| DP-07 | Publish portfolio documentation and interview notes with actual validation and measured demo results. Review dataset attribution, license and secrets before public sharing. |

Start each issue after its prerequisites are agreed. Record actual acceptance evidence in the corresponding issue or PR. The owner decides merge.
