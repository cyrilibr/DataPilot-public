# Proposed product brief (not yet implemented)

> Original product brief, kept as written. The application has since been implemented: see the [README](../README.md) and [INSTALL.md](INSTALL.md) for the current state.

DataPilot: a retail analytics platform with reproducible data ingestion, dimensional modeling, analytics, forecasting and a guarded natural-language SQL copilot. Target: a credible portfolio project for Data Analyst, Data Engineer, Data Scientist and AI Engineer internships.

Initial architecture proposal: Python 3.12, PostgreSQL, dbt Core, FastAPI, React/TypeScript, Docker Compose. Use a single licensed public retail dataset first. Verify source, license, columns and date coverage before choosing it. Add Airflow after the basic pipeline is working, not before. Add Power BI as a separate report only after the Gold layer is stable. ML forecast must compare with a naive baseline using a chronological split. LLM integration must support an offline/mock mode; live provider credentials and potential costs require explicit owner approval.

Non-goals for MVP: multi-tenancy, billing, Kubernetes, microservices, arbitrary database uploads, automated production deployments, training large models. Use real calculated metrics and label synthetic demo data clearly.

Proposed directory boundaries: `backend/` (API/ML), `warehouse/` (dbt/data models), `frontend/` (UI), `tests/`, `docs/`, `infra/`. Freeze an API contract before parallel frontend/backend implementation.
