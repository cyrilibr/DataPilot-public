# Demonstrating DataPilot: modes, workspaces and honest limits

The frontend builds in one of two modes, fixed at build time by `VITE_API_MODE` in `frontend/.env`. Changing modes requires a rebuild or a dev-server restart. Installation: [INSTALL.md](INSTALL.md).

| | `mock` (default) | `real` |
| --- | --- | --- |
| Data | Deterministic **synthetic** fixtures in the browser, labelled as such. Never real sales | The local API at `VITE_API_BASE_URL` (use `http://127.0.0.1:8000`), reading the published Olist release |
| Backend needed | None | Database, a publication and the API (INSTALL sections 6 to 9) |
| `?scenario=` | Forces demo states (below) | Ignored. Real mode never falls back to fixtures |
| `?copilot=fixture` | Turns on the recorded Copilot replay | Ignored. No Copilot is ever connected |
| Landing page `/` | "Open Copilot demo" goes to the fixture replay | Links to the Executive overview instead |

Add `?still` to any page to freeze animations in their final state, for example for screenshots.

## The seven workspaces

Routes are hash routes under `/app`, for example `http://127.0.0.1:5173/app#quality`.

| Route | Workspace | Real mode reads | Expected real-mode state when its input is missing |
| --- | --- | --- | --- |
| `#overview` | Executive overview | `/api/v1/dataset`, `summary`, `timeseries`, `categories` | No publication or database stopped: "unavailable" with Retry |
| `#forecasting` | Forecasting Lab | `/api/v1/forecasting-lab/comparison`, `backtest` | No artifact, or one built for another Gold release: unavailable (503). Historical evaluation only. It never shows an operational forecast |
| `#copilot` | AI Copilot | Nothing | Always "Not enabled": the composer can be typed in, Ask is disabled, nothing is sent (see below) |
| `#engineering` | Data Engineering Studio | `/api/v1/operations/pipeline` | Operations disabled unless the API was started with `infra/compose.operations.yaml` |
| `#quality` | Data Quality Center | `/api/v1/quality`, `checks`, `evidence` | Publications made before `infra/quality.sql` show evidence "not retained". The check inventory comes from the API image |
| `#monitoring` | System Monitoring | `/api/v1/operations/health` | As Engineering |
| `#catalog` | Data Catalog | `/api/v1/catalog`, `objects`, `lineage` | A build-time snapshot inside the API image. Its publication state is observed live |

## AI Copilot: three different things

Do not confuse these three. Only the first two can be shown.

1. **Fixture replay (frontend, mock mode only).** `/app?copilot=fixture#copilot` replays recorded responses: the four response examples of `POST /api/v1/copilot/turns` in `contracts/openapi.yaml`, plus clearly labelled illustrative fixtures. Nothing is interpreted and nothing leaves the browser. CI checks that the replayed contract examples still equal the contract (`frontend/src/api/contract-parity.test.ts`).
2. **Deterministic Copilot (backend, disposable synthetic test project only).** A rule-based interpreter turns a bounded question into SQL that a closed registry approved, and runs it on a restricted read-only role over approved Gold views. It runs only in the separately authorized synthetic test project (`infra/compose.copilot.yaml`, `infra/test-copilot.ps1`). See [DP05A_COPILOT.md](DP05A_COPILOT.md) and [DP05A_SECURITY.md](DP05A_SECURITY.md).
3. **Live Copilot: unavailable.** [V1 keeps live activation disabled](RELEASE_RECORD_V1.md#known-limitations). The stock API lists the `POST` route in `/openapi.json` and returns unavailable for a well-formed request because the executor is unconfigured. Operations reports the Copilot as `not_activated`.

## Forecasting Lab

INSTALL section 8 generates and publishes the artifact: `lab` prints one benchmark report, and `lab-publisher` validates it against the frozen provenance and the current Gold release, then writes `artifacts/forecasting-lab/current.json` atomically. The API reads only that file through a read-only mount. Republishing Gold makes the artifact stale, and the routes answer 503 until a new report is published. The results describe historical accuracy on that dataset only ([FORECASTING_LAB.md](FORECASTING_LAB.md)).

## Operations: deadline and latency

Engineering and Monitoring call the two Operations routes. Neither polls or retries automatically.

- **Deadline.** Each Operations request has a 30-second deadline covering both headers and body (`OPERATIONS_REQUEST_DEADLINE_MS` in `frontend/src/api/operations-types.ts`). On expiry the request is aborted and the panel shows a timeout with a manual Retry. Navigating away cancels the request without being reported as a timeout. No other workspace has an application deadline.
- **Where 30 seconds comes from.** It is an estimate, not a service limit: three times the 7 to 10 seconds the audit observed while the database was down.
- **Measured at release.** On the WSL2-hosted rehearsal host the first Operations request after the API started took 533 to 590 ms and warm requests 1.2 to 4.5 ms, on both browser origins. The 30-second deadline is therefore far above the observed range. These are single-run measurements on one host, not a service-level claim. A healthy response slower than 30 seconds would still be reported as a timeout.
- Sections can be up to 30 seconds old, because Operations caches heavy reads (`docs/DP06E_OPERATIONS_API.md`). Each section carries its own `observed_at`.

## Mock scenarios

`/app?scenario=<name>#<route>` in mock mode:

| Workspace | Scenarios |
| --- | --- |
| Overview | `error`, `unavailable`, `empty`, `slow` |
| Forecasting Lab | `error`, `unavailable`, `slow` |
| Catalog | `error`, `unavailable`, `empty`, `slow`, `truncated`, `unresolved` |
| Quality | the seven evidence-availability states plus `retained_runtime_failed`, `invalid_identity`, `error`, `service_unavailable`, `slow` |
| Engineering, Monitoring | every backend Operations state (`healthy`, `degraded`, ...) plus `disabled`, `validation_error`, `method_not_allowed`, `internal_error`, `slow` |

The authoritative lists live in `frontend/src/mock/*.ts` and `frontend/src/api/config.ts`.
