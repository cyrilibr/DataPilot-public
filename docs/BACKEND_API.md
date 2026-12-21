# DP-02 local analytics API

> **Historical milestone record, not setup instructions.** For installation use [INSTALL.md](INSTALL.md). This page omits the `artifacts/forecasting-lab` directory the API mount now requires. The evidence below is kept unchanged as a record of that milestone.

Use the Compose project and ignored env file of an existing [Gold release](BACKEND_GOLD.md). Substitute its project name and add the existing `--env-file` if needed. With its database running, start just the API.

```powershell
docker compose -p datapilot-bronze up --build --no-deps -d api
Invoke-RestMethod http://127.0.0.1:8000/api/v1/dataset
docker compose -p datapilot-bronze stop api
```

The API binds the host port to 127.0.0.1 only. Docker uses a separate bridge for that binding. PostgreSQL stays on the private network. The API container receives only the API password and database location. Local browser GET access allows localhost and 127.0.0.1 on port 5173 without credentials. Keep this unauthenticated service local.

The approved [OpenAPI document](../contracts/openapi.yaml) is served at `/openapi.json`. See [query rules](API_CONTRACT.md) and [metrics](METRICS.md). A request reads release metadata and analytics in a single read-only REPEATABLE READ transaction. Each SQL statement has a two-second timeout. Missing releases or incomplete daily coverage return 503. If separate requests return different versions, reload metadata and retry the analytics together.

Run the fixture commands in [the Silver runbook](BACKEND_SILVER.md) on an isolated synthetic project. The checks service publishes synthetic batches, including a publication between metadata and KPI reads. Never run checks on the Olist project. The API image includes no fixture code, dbt credentials or dataset files.
