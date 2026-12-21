# DP-06D Phase 3: isolated monitoring acceptance (M1-M9)

Status: **written, PENDING CI.** It has never run against Docker. Only its Docker-free simulation has run
(`tests/dp06d_monitor_tooling_check.py`), which proves the harness fails when a guarantee is violated, not that the real
services behave as simulated. Not dispatched; it runs on branch `validation/dp06d-monitor` or by manual dispatch only.

`infra/dp06d_monitor_acceptance.py` reuses the accepted Phase 2 harness (`infra/dp06d_acceptance.py`, loaded by path and not
modified): unique Compose project, image tags, volume and network; no host port; an empty environment file; the real
orchestrator as PID 1 of its own container; the real ingest and dbt publication of synthetic archives; ownership-proven cleanup;
a before/after fingerprint of the active environment. `infra/compose.dp06d-monitor.yaml` adds only this project's API service
(its own image tag, the invocation label, **no host port**, an empty scratch directory instead of the Lab artifacts). The harness
reaches the API with `docker exec` on `127.0.0.1:8000`, so the real `datapilot_api` role, the real views and the real exposure
guard are exercised. The Olist stack, Copilot and any live data are never referenced.

| id | scenario | what is asserted |
|---|---|---|
| M1 | views not installed | `not_installed`, no series other than `ledger_state`/attribution, `/readyz` unchanged |
| M2 | installed, empty ledger | `empty`, zero window, `no_publication`, latest-run gauges absent (not zero) |
| M3 | ingest blocked | `running`, supervision `held`, `awaiting_recovery` false, the running attempt |
| M4 | success, then repeat | `attributed` with the exact identity; the `already_current` repeat has no publication and keeps the attribution |
| M5 | cancel | `cancelled`, request recorded, no new attribution, sessions settled |
| M6 | publish timeout | `failed`/`timeout`, attempt `timed_out`, no attribution |
| M7 | `docker kill` | `held` before; then `not_held` and `awaiting_recovery` true (ledger still `running`); after recovery `interrupted`, `recovered`, `orchestrator_lost` |
| M8 | manual republication of the same version | `unattributed`; the earlier run's publication is `is_current` false |
| M9 | database stopped, then started | `unavailable/unreachable`, no stale data, `/readyz` 503 and `/livez` 200, no internals, same API process afterwards. One successful status response must show healthy readiness, the expected publication identity and recovered orchestration together. |

Always: every orchestration section carries only declared keys and no forbidden string; orchestration series stay at 43 or fewer
with closed names and labels. Compatibility checks pin HTTP statuses, headers and refusal envelopes for all four operational
routes, nested DP-06C status contracts and all legacy metric families. Stable fixture samples tie legacy gauges to the status
response, and process-local counters and histogram buckets are checked against their meaning. Observing changes nothing it reads. The API log
holds no credential or traceback; the SQL boundary scripts (Copilot, ledger, monitor) pass; the accepted files are byte-identical
before and after; cleanup leaves nothing and the environment fingerprint is unchanged.

The run **fails** on a failed assertion, an exception, a mandatory assertion that was never evaluated (60 are registered; a
skipped step cannot pass), an unregistered assertion, or a leftover resource.

Fallback cleanup validates the existing Phase 2 ownership claim and derives the original Lab scratch name from its run ID
and ownership token. It removes the empty directory by its exact name and reports a failure if it contains unexpected files.

Not covered here, by design: a cancellation still pending while the run is `running` (too short to observe deterministically;
it is covered against real PostgreSQL in `tests/test_pipeline_monitor_postgres.py`), a window larger than 50 runs (the 55-run
test and the boundary script), and the grace boundary of `awaiting_recovery` (portable tests).
