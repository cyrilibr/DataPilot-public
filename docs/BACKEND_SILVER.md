# DP-01 Silver

> **Historical milestone record, not setup instructions.** For installation use [INSTALL.md](INSTALL.md). These commands assume batch `1` and stop before the Quality, pipeline and monitoring migrations. The evidence below is kept unchanged as a record of that milestone.

Use the existing Bronze project, credentials and volume. Substitute its Compose project name and pass the same `--env-file` if using a nondefault file. Use a separate project for synthetic checks. Neither Silver nor checks mounts the archive. Run the migration on every new or existing Bronze database before using Silver. It runs transactionally and can be repeated.

```powershell
docker compose -p datapilot-bronze-fixtures up -d --wait db
Get-Content -Raw infra/silver.sql | docker compose -p datapilot-bronze-fixtures exec -T db psql -X -U postgres -d datapilot
Get-Content -Raw infra/gold.sql | docker compose -p datapilot-bronze-fixtures exec -T db psql -X -U postgres -d datapilot
docker compose -p datapilot-bronze-fixtures run --build --rm checks

# On the running Olist project, after confirming the successful batch in bronze.batches
Get-Content -Raw infra/silver.sql | docker compose -p datapilot-bronze exec -T db psql -X -U postgres -d datapilot
docker compose -p datapilot-bronze run --build --no-deps --rm silver python -m warehouse.silver 1
```

Check each exit code before continuing. Use the Python entry point to validate the batch and serialize builds. Only dbt can create Silver relations among the workload roles. Closed Bronze batches reject metadata changes and further file or record inserts. Bootstrap administrators remain trusted. The loader still controls running batches.

Silver is private scratch space for one successful Bronze batch at a time. dbt replaces tables individually. A failed build can leave partial or stale tables. Use only a complete successful build and rerun after fixing a failure. Gold must isolate and validate its own release before any atomic publication.

## Evidence

- Compare `silver.reconciliation` to the file ledger and raw counts. All source rows must survive with contiguous record numbers. Required-field, status, key and orphan failures block the build. Amounts are compared to Bronze per source record before aggregation.
- Inspect `record_number` and `unnest(issues)` on typed tables with cast fields for missing or invalid values. The timestamp parser accepts Olist's second-resolution local format. Optional malformed values become null. Keep the delivery and on-time flags in `order_diagnostics` separate. Compare calendar dates only after eligibility checks.
- Group `review_diagnostics` by outcome. Score and answer time determine validity. Missing creation times rank last on ties. Join only `selected_reviews` to orders for review metrics and restrict those metrics to delivered orders.
- `order_diagnostics.payment_delta` is paid minus merchandise and freight after independent rollups. A missing side gives null. Keep missing-payment and delivered-without-items flags visible. Never multiply payments by installments or join item and payment lines directly.

Batch 1 retained all 1,550,922 records across the nine files listed in [Bronze](BACKEND_BRONZE.md). Of 99,224 candidates, 98,673 were selected, 551 were unselected and none invalid. One order lacked payment, zero delivered orders lacked items and 576 comparable orders had nonzero deltas totaling +BRL 2,870.39. Both delivery cohorts contained 96,470 orders. These are historical validation counts, not a published release. See [data model](DATA_MODEL.md) for attribution and [metrics](METRICS.md) for reporting rules.
