![DataPilot: retail analytics that shows its work. An evidence panel lists the figure, its dates and its dataset version. Synthetic fixture data.](docs/gallery/launch/datapilot-banner.png)

# DataPilot

**A local-first retail analytics platform where every figure can show its work.** DataPilot turns an Olist archive into a versioned PostgreSQL warehouse and brings business metrics, historical forecast backtests and pipeline evidence into a seven-workspace web application.

**[Try the interactive demo](https://cyrilibr.github.io/DataPilot-public/)** · [Download offline HTML](https://github.com/cyrilibr/DataPilot-public/releases/download/v1.0.0-demo.1/DataPilot-Demo.html) · **[Watch the 57-second trailer](https://github.com/cyrilibr/DataPilot-public/releases/download/v1.0.0-portfolio.1/DataPilot-Trailer.mp4)** · [Install the full system](docs/INSTALL.md) · [Product gallery](docs/gallery/README.md) · [Architecture](#architecture) · [Engineering evidence](docs/ENGINEERING_EVIDENCE.md)

The live GitHub Pages demo serves the exact verified `v1.0.0-demo.1` single-file HTML artifact (1.7 MB) directly in your browser—or download it to run offline with nothing to install. All seven workspaces use synthetic fixture data, precomputed backtests, and recorded Copilot answers, with no backend connection. [Release notes and checksum](https://github.com/cyrilibr/DataPilot-public/releases/tag/v1.0.0-demo.1)

`Python 3.12` · `FastAPI` · `PostgreSQL 16` · `dbt` · `React 19` · `TypeScript` · `Docker Compose` · `GitHub Actions`

![Animated preview: opening the Home furnishings figure shows its amount, date interval and dataset version. Synthetic fixture data.](docs/gallery/launch/datapilot-preview.gif)

*Images in this README and the trailer show the V1.0.0 interface in mock mode, on synthetic fixtures. The figures shown are not the Olist results.*

## Engineering highlights

- **Atomic publication.** dbt builds Silver and Gold in a candidate schema. One transaction publishes the data with its quality evidence, or publishes nothing. [Publication pipeline](docs/ARCHITECTURE_DIAGRAMS.md#b-warehouse-publication-and-pipeline-orchestration)
- **Traceable figures.** Metrics have written definitions and denominators. The interface shows the dates and dataset version behind each figure. [Metric definitions](docs/METRICS.md)
- **Forecasts judged on the past.** Seven models compared by rolling backtest under a frozen protocol, with interval coverage reported even where it misses its target. [Forecasting Lab](docs/FORECASTING_LAB.md)
- **Narrow data access.** The API reads approved views through a read-only role. The database has no host port. [Access boundaries](docs/ARCHITECTURE_DIAGRAMS.md#d-governance-and-api-access-boundaries)
- **Tested against real PostgreSQL.** 1,404 backend tests, 622 frontend tests and 59 enforced data checks. [Verified at release](#verified-at-release)

**More documentation:** [developer documentation](docs/README.md) · [V1.0.0 release record](docs/RELEASE_RECORD_V1.md) · [V1 limitations](#v1-limitations)

## Try the seven workspaces

The quickest way is the **[live GitHub Pages demo](https://cyrilibr.github.io/DataPilot-public/)** or the [downloadable offline HTML file](https://github.com/cyrilibr/DataPilot-public/releases/download/v1.0.0-demo.1/DataPilot-Demo.html), both of which need no installation. [How it is built and tested](docs/OFFLINE_DEMO.md).

To run the same interface from source, install [Git](https://git-scm.com/downloads) and [Node.js 26.14.0 with npm](https://nodejs.org/download/release/v26.14.0/). The demo runs entirely in the browser with labelled synthetic fixtures. It needs no backend, database, Olist download, API keys or paid services.

**PowerShell**

```powershell
git clone https://github.com/cyrilibr/DataPilot-public.git DataPilot
Set-Location DataPilot/frontend
npm.cmd ci
Copy-Item .env.example .env
npm.cmd run dev -- --host 127.0.0.1 --port 5173 --strictPort
```

**Bash**

```bash
git clone https://github.com/cyrilibr/DataPilot-public.git DataPilot
cd DataPilot/frontend
npm ci
cp .env.example .env
npm run dev -- --host 127.0.0.1 --port 5173 --strictPort
```

1. Wait for Vite to print its local address, then open [http://127.0.0.1:5173/app#overview](http://127.0.0.1:5173/app#overview) in a browser. Use the sidebar or mobile menu to switch workspaces.
2. Open the [Copilot fixture replay](http://127.0.0.1:5173/app?copilot=fixture#copilot), choose **Show GMV by day**, then press **Ask** to see a recorded answer and its evidence.
3. Press **Ctrl+C** in the terminal running Vite to stop it. If Windows asks to terminate the batch job, enter **Y**.

If port 5173 is occupied, stop the process using it before restarting Vite. Run the [full-stack installation guide](docs/INSTALL.md) to load Olist into your own local warehouse. See the [demo guide](docs/DEMO.md) for workspace routes and fixture scenarios.

## The seven workspaces

| Workspace | What it shows | Source in real mode |
| --- | --- | --- |
| **Executive overview** | Orders, delivered merchandise GMV (BRL), average order value, cancellation rate, delivery time, on-time rate and review score, by day, week or month and by category, with denominators beside every rate | `/api/v1/dataset`, `summary`, `timeseries`, `categories` |
| **Forecasting Lab** | Seven models backtested on weekly order arrivals: per-fold forecasts, 80% interval coverage, a model-by-lead matrix and warnings. Historical evaluation only | `/api/v1/forecasting-lab/*` |
| **AI Copilot** | Replay of recorded synthetic answers (mock mode, opt-in). In real mode it states that it is not enabled and sends nothing | None |
| **Data Engineering Studio** | Pipeline runs, stage attempts, retained dbt build evidence and a publication comparison | `/api/v1/operations/pipeline` (opt-in) |
| **Data Quality Center** | The check inventory, retained evidence for the current publication, and per-check detail | `/api/v1/quality/*` |
| **System Monitoring** | Bounded readiness, component state and orchestration summary, each section with its own observation time. Not a telemetry or SLA dashboard | `/api/v1/operations/health` (opt-in) |
| **Data Catalog** | Warehouse objects, their metadata and one-hop lineage | `/api/v1/catalog/*` |

[![DataPilot Executive overview in the light theme: seven KPI cards headed by R$1,397,021 delivered merchandise GMV, above daily GMV and order-volume charts, labelled Synthetic demo data.](docs/gallery/hero/overview-light.png)](docs/gallery/README.md)

*Executive overview, synthetic fixtures.* [See every workspace, dark mode and mobile in the product gallery.](docs/gallery/README.md)

## Architecture

```mermaid
flowchart TB
  Z["Olist ZIP<br/>outside the repo, read-only"] --> PL["Pipeline<br/>supervised ingest + publish"]
  subgraph PG["PostgreSQL 16, private network, no host port"]
    direction LR
    B[("Bronze<br/>raw records")] --> D["dbt build<br/>Silver + Gold models<br/>candidate schema"]
    D --> PUB[("published snapshot<br/>+ quality evidence")]
    PUB --> VW["gold.v_* views<br/>approved for the API"]
    LG[("pipeline ledger")]
  end
  PL -- "loader role" --> B
  PL -- "dbt role, one transaction" --> PUB
  PL -- "ledger role" --> LG
  VW -- "read-only API role" --> API["FastAPI<br/>127.0.0.1:8000"]
  LG -. "monitor views" .-> API
  LAB["Forecasting Lab<br/>frozen evaluator"] -- "reads Gold" --> VW
  LAB -- "benchmark report" --> LP["Lab publisher<br/>checks frozen provenance<br/>and the Gold release"]
  LP -- "atomic write" --> ART["artifacts/forecasting-lab<br/>current.json"]
  ART -- "read-only mount" --> API
  API --> UI["React frontend<br/>127.0.0.1:5173<br/>seven workspaces"]
```

Detailed diagrams of publication and orchestration, the Lab lifecycle and the access boundaries are in [docs/ARCHITECTURE_DIAGRAMS.md](docs/ARCHITECTURE_DIAGRAMS.md). Design rationale: [architecture design record](docs/ARCHITECTURE.md).

## Verified at release

The following figures come from the V1.0.0 release record. Frontend, backend and runtime counts describe separate scopes. See [engineering evidence](docs/ENGINEERING_EVIDENCE.md) for sources and definitions.

| Evidence | Result |
| --- | --- |
| Workspaces | 7, all implemented |
| Frontend tests (Vitest) | 622 passed in 31 files. They include 43 contract-parity tests |
| Backend tests (pytest, real PostgreSQL, synthetic data) | 1,404 passed, 1 skipped (it needs a disposable project) |
| Runtime acceptance harness (private, synthetic fixtures) | 316 check results passed, none failed or skipped: 60 underlying monitoring checks plus 256 supplemental results (141 distinct checks, repeated across scenario states) |
| Forecasting Lab | 7 models on 2 splits: 14 model/split backtests, all served with HTTP 200 on the Olist run |

## V1 limitations

- **Olist-specific.** There is no adapter for other datasets.
- **Local and unauthenticated.** One trusted user. Services bind to `127.0.0.1`. Host and Origin filtering is not authentication. Do not expose it on a network.
- **Historical forecasting only.** No operational forecast and no calibration guarantee. Interval coverage is below target.
- **Copilot.** Deterministic backend and frontend fixture replay only. The live Copilot is intentionally not enabled, and there is no LLM inference.
- **Full-stack qualification.** Tested on an isolated Linux Docker Engine under WSL2. Native Windows Docker Desktop, Git Bash for full-stack installation and standalone Linux are unverified.
- **Not tested:** assistive technology, non-Chromium browsers for the full system, a process kill during the open publication transaction, and a synthetic 50-week end-to-end Lab run (the Olist end-to-end run was accepted instead).
- **Build drift.** Cold builds download pinned wheels, one pinned Debian package and npm packages from live indexes, so a future rebuild can fail without any repository change.
- **Not production software.** No production-readiness claim is made.

## Data and licensing

DataPilot source code is available under the [MIT licence](LICENSE). See [attribution and third-party notices](THIRD_PARTY_NOTICES.md) for the scope of the grant, contributor credit and upstream terms.

Obtain the [Brazilian E-Commerce Public Dataset by Olist](https://www.kaggle.com/datasets/olistbr/brazilian-ecommerce) separately. It is distributed under [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/). Keep the archive, raw rows, derived exports, credentials and generated artifacts outside Git.
