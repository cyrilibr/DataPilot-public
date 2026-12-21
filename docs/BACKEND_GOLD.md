# DP-01 Gold publication

> **Historical milestone record, not setup instructions.** For installation use [INSTALL.md](INSTALL.md). This command publishes batch `1` directly. A fresh database also needs `infra/quality.sql` first, or publication fails closed. The evidence below is kept unchanged as a record of that milestone.

Use the existing Compose project name, env file and running Bronze database. Apply [Silver](BACKEND_SILVER.md) first on new databases. Execute the following commands separately, stopping on error. Use the verified successful batch ID and its true source (`olist` or `synthetic`). The operator supplies provenance because the original ledger stores only the archive digest.

```powershell
Get-Content -Raw infra/gold.sql | docker compose -p datapilot-bronze exec -T db psql -X -U postgres -d datapilot
docker compose -p datapilot-bronze run --build --no-deps --rm silver python -m warehouse.gold 1 olist
```

The existing Silver image contains both entry points. CI uses the isolated synthetic checks in the Silver runbook. No archive mount is needed.

## Release boundary

Both entry points take the same session advisory lock. A busy lock rejects the second build. Gold rebuilds the full dependency graph from one closed Bronze batch in private `candidate`. It never consumes partially replaced `silver` tables. Inspect dbt results, candidate reconciliation, review outcomes and order diagnostics before diagnosing a failed build. Candidate data is disposable and may be incomplete on failure.

The publisher checks the run artifacts, locks candidate tables and verifies their dbt invocation IDs and batch identity. One PostgreSQL transaction replaces private dimensions, facts, daily aggregates and singleton metadata. Stable views read the new rows at commit. DELETE and INSERT preserve older row versions for concurrent readers. Use a single read-only REPEATABLE READ transaction per API request, including the metadata read. Only the three reporting views are granted to the API.

The version includes source, archive SHA-256 and a SHA-256 over model/configuration files, publication code and Gold migration. Retrying the active version leaves its publication time unchanged. Failed builds leave the current release available. Rerun after correcting the fault. Future column changes require an explicit migration.

## Reading the reports

Use half-open purchase dates. Sum daily components before applying [metric formulas](METRICS.md). Divide delivery seconds by eligible orders and 3,600. Divide review score sum by reviewed orders. Use null for a zero denominator. Round only final results. Daily rows include calendar gaps. Category totals cover delivered items including missing categories. Payment totals remain private diagnostics.
