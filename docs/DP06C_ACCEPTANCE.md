# DP-06C isolated synthetic acceptance

Status: **tooling and workflow complete, never executed against real Docker.** Docker was not run while writing it. The scenario logic is verified locally against a simulated backend (below), and nothing else. A first run needs a Linux host with Docker and owner authorization, and may reveal wrong expectations (see "Unverified expectations").

```bash
python3 infra/dp06c_acceptance.py        # Linux, Docker CLI + Compose >= 2.24, no other dependency
```

Exit code 0 only when every mandatory assertion ran and passed, no exception occurred, and cleanup left nothing behind.

## Files

| File | Role |
|---|---|
| [`infra/dp06c_acceptance.py`](../infra/dp06c_acceptance.py) | Orchestrator (stdlib only): scenario, assertion registry, isolation, cleanup. |
| [`tests/dp06c_driver.py`](../tests/dp06c_driver.py) | Synthetic publication driver, run inside the isolated `checks` container. |
| [`infra/dp06c_contract_probe.py`](../infra/dp06c_contract_probe.py) | Existing-contract probe, piped into the real API container. |
| [`infra/compose.dp06c-acceptance.yaml`](../infra/compose.dp06c-acceptance.yaml) | Compose override: per-run image tags, no host port, scratch Lab mount. |
| [`tests/dp06c_tooling_check.py`](../tests/dp06c_tooling_check.py) | Docker-free self-check of the tooling (not collected by default pytest). |

## Isolation (checked, not assumed)

* **Unique names per run.** Run id = 4 random bytes. Compose project `dp06c-<run>`; images `dp06c-<run>/warehouse:bronze|silver|checks` and `dp06c-<run>-api`; API container `dp06c-<run>-api`; volumes and networks are project-scoped. The fixed `datapilot-warehouse:*` tags of the active environment are never built or tagged.
* **No host port.** The override clears the `api` mapping (`ports: !reset []`). The API starts with `compose run -d` (no `--service-ports`) and is probed with `docker exec` on its own loopback. The existing `127.0.0.1:8000` binding is neither used nor changed. Preflight fails if the rendered Compose model publishes any port or uses an image outside the run's prefix (other than the pinned `postgres` digest), and `access.no_host_port` re-checks the running container.
* **No implicit configuration.** Docker Compose silently loads a `.env` file from the project directory and honours inherited `COMPOSE_*` variables. Every Compose call therefore starts `docker compose --env-file <empty file in a private temp directory> -p dp06c-<run> ...`, and the child environment is the inherited one minus every `COMPOSE_*` variable (`DOCKER_*` connection settings and `PATH` are kept). `compose.yaml` interpolates only the four password variables, all generated per run (a self-check fails if that changes), and preflight fails if the rendered model's project name is not `dp06c-<run>` or any volume or network is `external`.
* **No active data.** Own database volume, own random passwords (`secrets.token_hex`, passed only through the subprocess environment, never printed), no Olist archive. The Lab mount is an empty scratch directory (`mkdtemp`, mode 0755, so the image's unprivileged user sees an *empty* directory rather than a permission error). `lab` and `lab-publisher` are never started.
* **Ownership before destruction.** Cleanup removes nothing until `claim()` succeeded, and `claim()` runs only after preflight proved that no container, volume, network or image carries this run's names, and re-checks right before the first build. A failed preflight or a name collision therefore ends the run with a failure and removes nothing that existed before (regression-tested with the real backend and a recording command runner). Only the run's own scratch directories are always removed.
* **Non-interference proof.** A fingerprint of containers, volumes, networks and the `datapilot-warehouse:*` image IDs is taken before the first build and compared after cleanup (`cleanup.fingerprint_unchanged`). Destructive commands name only the run's own container or the run's own images: no `prune`, no `kill`, no name-pattern stop (asserted by the self-check).

## What makes the run fail

* any failed assertion, or any exception (reported, then cleanup still runs);
* **any mandatory assertion not evaluated.** All 42 ids in `MANDATORY` must be recorded, so a skipped phase or a crash mid-scenario cannot pass. An unregistered assertion id also fails;
* the publication driver not exiting 0 with a pytest summary line on **stdout** that reports exactly `1 passed` (Docker Compose progress and warnings go to stderr and are never parsed; any skipped, failed or error line, a second test, or trailing stdout noise fails; a missing `DP06C_PUBLICATION` raises `KeyError`, never skips);
* the contract probe not exiting 0, in addition to a clean JSON report covering every documented GET path;
* any generated credential in a diagnostic: every detail, exception text, subprocess error and printed line is redacted (whole values, and fragments of 12 or more characters cut off by truncation) before it is stored or printed;
* unexpected application errors: every `ERROR` log line must be a database-outage class (`OperationalError`, `AdminShutdown`, `InterfaceError`) or `IncompleteSnapshot`. Any other class fails, as do unstructured lines, tracebacks, SQL, the word `password`, the API password value, a query string in an access-log route, and a non-zero `datapilot_observability_errors_total`;
* leftovers after cleanup: containers, volumes, networks (by Compose label), images (by prefix) and the scratch directory.

## Scenario

1. **Preflight.** Compose >= 2.24; rendered model isolated; no leftovers; fingerprint.
2. **Build and schema.** `compose up -d --wait db`; `infra/silver.sql`, `gold.sql`, `quality.sql` via `psql -v ON_ERROR_STOP=1`; `compose build api checks`.
3. **Real API, empty warehouse.** `/livez` 200; `/readyz` 503 (`database: ok`, `publication: missing`); `/metrics` has `datapilot_publication_observed 0`, `datapilot_ready 0`, `datapilot_database_up 1` and no quality or pipeline samples; `/ops/status` has publication `unavailable`, quality not retained with no counts, pipeline `unavailable`, `forecasting_lab: missing`, `copilot: not_activated`.
4. **Publication A.** Real Gold publisher through `tests/dp06c_driver.py`: `tests.test_silver.fixture(...)` then `warehouse.gold.publish(batch, "synthetic")` (dbt build, verification, quality-evidence retention). Then `/readyz` 200 `ready`; evidence `retained` for A's dataset version; pipeline duration > 0 labelled `historical`; metrics state `retained`, passed checks, pipeline gauge and published timestamp.
5. **Existing contract (A).** Inside the container every one of the 14 documented GET paths is called and validated against `contracts/openapi.yaml`; `/openapi.json` equals the contract file; each response has a 32-hex `X-Request-ID` and `Cache-Control: no-store`; the probe fails if a documented GET path is not covered. The two Forecasting Lab routes must answer their documented 503 (no artifact in this scenario). The POST Copilot route is not exercised (Copilot is not activated).
6. **Access restrictions.** Loopback hosts 200 (positive controls); foreign `Host` 404; `Origin` 404; `Forwarded`, `X-Forwarded-For`, `X-Forwarded-Proto` 404; `/livez?x=1` 422; no host port binding.
7. **Publication B replaces A**, a second synthetic publication with different content, while a poller samples `/livez`, `/readyz`, `/ops/status` and `/metrics` about once a second. For every sample, quality and pipeline `dataset_version` are null or equal to the observed publication; `retained` implies equal; pipeline duration and quality counts are exported only while evidence is retained for the observed publication. The samples must include both A and B and converge to `retained` for B within 90 s (30 s evidence TTL plus 5 s probe TTL, with margin). A transient `publication_changed` is allowed; foreign evidence is not.
8. **Database loss** (`compose stop db`, isolated project only). For 45 s: `/livez` is 200 in every sample; `/readyz` is 503 within 15 s and stays 503; `/api/v1/dataset` answers 503 `DATA_UNAVAILABLE` whose `request_id` equals `X-Request-ID`; metrics show `datapilot_database_up 0`, `datapilot_ready 0` and a higher `datapilot_database_errors_total`; once settled, no quality counts, no pipeline run, no dataset version, evidence not retained; no leakage in any sample.
9. **Recovery** (`compose up -d --wait db`, **no API restart**). `/readyz` 200 within 15 s; retained evidence for B within 45 s; the API container's `StartedAt|RestartCount|Running` are identical to before the outage; the contract probe passes again.
10. **Logs.** `docker logs` of the API is scanned as described above.
11. **Cleanup and verification.** `docker rm -f` the API container, `compose down -v --remove-orphans`, `docker rmi -f` the run's images, remove the scratch directory; list leftovers; compare fingerprints.

The orchestrator does **not** repeat the full `checks` pytest suite; the existing `bronze` job already runs it on every push.

## Verified locally (no Docker, no PostgreSQL)

`tests/dp06c_tooling_check.py` (53 tests) runs the **real** `Acceptance` scenario code against a simulated backend that follows the documented semantics (identity probe 5 s, evidence probe 30 s, mismatch states, outage, recovery), then breaks the simulation on purpose. It proves that the acceptance **fails** on: cross-publication leakage, a skipped or failed driver, a contract failure, an uncovered contract path, lost liveness, readiness that never degrades, analytics that ignore the outage, an API restart, evidence that never returns, a published port, a dirty start, a secret in logs, an unexpected `ERROR` line, an unstructured log line, telemetry errors, a leftover resource, a change to the active environment, an exception mid-scenario (cleanup still runs), a silently skipped phase, a driver exit code, extra test or stdout pollution, a probe exit code, a wrong project name or external resource, and a credential in any diagnostic. Separate tests drive the **real** `DockerBackend` with a recording command runner to pin the `--env-file` and `COMPOSE_*` handling, the ownership rules (a collision or failed preflight issues no mutating command) and subprocess-error redaction. It also parses every script, checks that the override retags every fixed image of `compose.yaml` (it fails if `compose.yaml` gains one) and that the driver stays out of default test collection.

```bash
python3 -m unittest -q tests/dp06c_tooling_check.py     # stdlib only; python -m pytest also works
```

This does **not** prove the real services behave as the simulation does. That is what the first run is for.

## Unverified expectations (a first failure may be a wrong expectation, not a product defect)

* An empty but migrated warehouse reads as `publication: missing` (`queries.IncompleteSnapshot`) rather than another error class.
* Readiness is `ready`, not `degraded`, on the real image (catalog snapshot and quality inventory are baked in).
* The synthetic publication retains `invocation_started_at` (dbt-core 1.10.15 emits it), giving a positive pipeline duration, and at least one passed check.
* 45 s is long enough for the 5 s identity probe and the 30 s evidence probe to settle during the outage, and `compose stop` produces only the allowed error classes.
* `compose config --format json` and the `!reset` tag behave as in Compose 2.24+; sampling at about 1.5 s per sample (four `docker exec` calls) is enough to observe the A-to-B transition. If B never shows a mismatch state, `b.samples_cover_both` still passes as long as both versions were sampled.
* A `Host` header override through `urllib` reaches the guard unchanged.

Not covered, on purpose: a real Forecasting Lab artifact (`available` and `stale` are covered locally with the real `lab_artifact.require_snapshot`; this scenario checks `missing` on the real image), Prometheus or Grafana, authentication, load and performance, and the active Olist services.

## CI integration

[`.github/workflows/dp06c-acceptance.yml`](../.github/workflows/dp06c-acceptance.yml) is a separate workflow; `bronze.yml` is untouched. It runs on **push to `validation/dp06c` only** and on `workflow_dispatch`, with `contents: read`, the same pinned `actions/checkout` as `bronze.yml`, a 45-minute timeout, the Docker-free self-check first and the isolated acceptance second. It is not triggered by backend pushes or pull requests, so the roughly 25 to 30 minutes of image builds and scenario are not paid on every change. It uses no secret, no registry login and no new action; the orchestrator generates its own ephemeral passwords. A separate runner per workflow run means the fixed `datapilot-warehouse:*` tags of the `bronze` job and the unique tags here cannot collide.

## Evidence to return after the first run

The `[PASS]` / `[FAIL]` list and the final `ACCEPTANCE PASSED|FAILED`, the transition samples if a `b.*` assertion fails, and the job duration. No raw logs: the orchestrator never prints a password.
