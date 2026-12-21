# Installing DataPilot V1

This is the single authoritative setup path for DataPilot V1.0.0. Older milestone runbooks (`docs/SETUP.md`, `docs/BACKEND_*.md`, the Reproduce section of `docs/FORECASTING_LAB.md`) are kept as history. Where they disagree with this guide, this guide wins.

> V1.0.0 was qualified on an isolated Linux Docker Engine under WSL2, with Ubuntu 24.04.5 x86-64, a fresh checkout and an owner-acquired Olist archive. All 15 rehearsal checks passed with one minor gap: the pre-publication Lab state was checked at the API only. See the [release record](RELEASE_RECORD_V1.md). Standalone Linux, Windows Docker Desktop and Git Bash full-stack installation remain unverified. For a frontend-only setup, use the [quick demo](../README.md#try-the-seven-workspaces).

DataPilot is a trusted, single-user, local workstation application. Every service binds to `127.0.0.1` only and the API has no authentication. Do not expose it on a network.

## 1. What you are installing

| Part | Runs as | Role |
| --- | --- | --- |
| PostgreSQL 16 (`db`) | Compose service, private network, no host port | Bronze raw records, Silver typing, Gold publication, Quality evidence, pipeline ledger |
| Pipeline (`pipeline`) | One-off container | Orchestrated ingest of the Olist archive, then Silver/Gold build and atomic publication (dbt) |
| Forecasting Lab (`lab`, `lab-publisher`) | One-off containers | Frozen historical benchmark, then publication of its artifact for the API |
| API (`api`) | FastAPI on `127.0.0.1:8000` | Read-only analytics, Catalog, Quality, Forecasting Lab; optional Operations |
| Frontend (`frontend/`) | Vite on `127.0.0.1:5173` | Seven workspaces, in `mock` or `real` mode (see [DEMO.md](DEMO.md)) |

See the [architecture diagrams](ARCHITECTURE_DIAGRAMS.md) and [repository layout](README.md).

## 2. Prerequisites

Choose one platform. Only Linux was rehearsed, on a WSL2-hosted Docker Engine. The Windows options below are untested guidance.

**Ubuntu under WSL2, x86-64 (tested reference).**
- Git, Docker Engine with BuildKit, and Docker Compose v2.24 or newer. The images use `RUN --mount`, `COPY --chmod` and `!reset`, which need BuildKit and a recent Compose.
- Node.js 26.14.0 with npm (`frontend/.node-version`) for the frontend. On a minimal Linux image Node needs the `libatomic1` package (for example `sudo apt-get install libatomic1`). The rehearsal had to install it.
- Bash, cURL, OpenSSL and GNU core utilities such as `sha256sum`. Python 3.12 on the host is used only for the optional repository and frontend contract checks. The application services use containerized Python and PostgreSQL.
- Use a dedicated Docker daemon if you can. `compose.yaml` uses fixed image tags (`datapilot-warehouse:bronze`, `:silver`, `:checks`, `:pipeline`), so a project name alone does not isolate builds that share one daemon.

**Standalone Linux x86-64 (unverified).** The Bash commands use standard Linux permissions and tooling. Use the same prerequisites and run each verification checkpoint below.

**Windows 10/11 x86-64 (untested).**
- Docker Desktop using Linux containers on the WSL 2 backend.
- **Recommended:** run the Linux procedure inside a WSL 2 distribution and clone into the WSL file system, not `/mnt/c`. Linux Git does not convert line endings, and POSIX permissions behave as on Linux.
- **Alternative:** a Git for Windows checkout driven from Git Bash. Complete the line-ending check in section 3 and export `MSYS_NO_PATHCONV=1` in the same shell before running Docker commands. Git Bash otherwise rewrites paths such as `/archive/olist.zip`. Bind-mount ownership for the UID 65534 containers is unverified.
- Do not use Windows PowerShell 5.1 redirection (`>`) or `Get-Content | psql` for any step here. `>` re-encodes output (UTF-16 with a byte-order mark), which corrupts the Lab report. Every command below is bash.

**All platforms.**
- The Forecasting Lab's frozen provenance requires `linux/amd64` containers (`lab/v2_provenance.json`: Python 3.12.16, `x86_64`). Native Arm64 output does not match that provenance. Emulation is unverified.
- Ports `127.0.0.1:8000` and `127.0.0.1:5173` must be free. Stop on a collision rather than changing ports: the API's browser allowlist is fixed to `http://localhost:5173` and `http://127.0.0.1:5173`.
- Building the images downloads base images, Python wheels, Debian packages and npm packages. Offline installation is possible only from already built images and a populated npm cache.
- Requirements were not measured systematically. The audit suggests at least 4 vCPU, 8 GiB RAM and 20 GiB free disk as a starting budget, not a requirement. For reference, the rehearsal ran on a 16 GiB host with a Linux VM of about 7.8 GiB, and building the images plus running the full test suite pushed available host memory down to about 185 MiB without failure. Close other workloads.

## 3. Get an exact, LF-clean checkout

```bash
git clone https://github.com/cyrilibr/DataPilot-public.git DataPilot
cd DataPilot
git rev-parse HEAD
git status --porcelain
```

Record the commit printed by `git rev-parse HEAD`. A fresh checkout has no output from `git status --porcelain`. The portfolio snapshot includes post-release documentation. The [release record](RELEASE_RECORD_V1.md) identifies the original qualified V1.0.0 source and the frozen Gold and evaluator revisions.

Some files are hashed into published identities or validated byte for byte: the Gold revision inputs, the Lab evaluator inputs and both quality inventories. `.gitattributes` pins them to LF. Docker builds copy files from your working tree, so check that the bytes on disk are LF too:

```bash
git ls-files --eol | grep -E 'attr/(text eol=lf|-text)' | grep -v 'w/lf'    # must print nothing
python3 -m unittest -q tests/line_endings_repo_check.py tests/lab_runtime_repo_check.py   # optional, stdlib only
```

**Refreshing an older Windows checkout.** A Git for Windows checkout created before these attributes existed keeps the old CRLF files after `git pull` or `git checkout`. Git reports them as clean because only the attributes changed, so `git checkout -- <file>` alone does not rewrite them. Measured in a scratch clone moved from `6694456` to `4f7bb58`: 44 pinned files stayed CRLF while `git status` was empty.

Make a fresh clone in a new directory and repeat the LF check. Keep any existing local settings and evidence with the old checkout until the new one passes.

## 4. Acquire the dataset (separately, never committed)

DataPilot uses the [Brazilian E-Commerce Public Dataset by Olist](https://www.kaggle.com/datasets/olistbr/brazilian-ecommerce). The repository does not contain it and must never contain it: `.gitignore` excludes `*.zip` and `*.csv`.

- Download the original ZIP yourself. Kaggle states the licence as [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/). Check the licence shown for the copy you actually acquire before any use or redistribution. It permits non-commercial use with attribution and share-alike. Credit Olist, and say that DataPilot's outputs are transformations of the data.
- Keep the ZIP unmodified in a dedicated directory outside the repository, for example `~/datapilot-input/olist.zip`. Record its SHA-256 (`sha256sum olist.zip`). The copy used during development had `967e41e04fc306fe604e2a693f488995a8b41e5047418f8a5c8e4abd6deca784`. A different digest is a different dataset version, not necessarily an error.
- At the root of the ZIP, include each of the [nine named Olist CSVs](BACKEND_BRONZE.md#measured-validation-and-handoff) once with its original ordered header. A parent folder, duplicate member or extra CSV causes validation to fail. The exact headers are in [the loader contract](../warehouse/olist.py).
- The pipeline container runs as UID 65534, which must be able to read the directory and the file. On Linux, for example: `chmod 0755 ~/datapilot-input && chmod 0644 ~/datapilot-input/olist.zip`. Never make anything world-writable.

The [MIT code licence](../LICENSE) applies to the DataPilot source snapshot. See the [third-party notices](../THIRD_PARTY_NOTICES.md) for attribution and separate dataset terms.

## 5. Configure secrets and directories

Run from the repository root. [`.env.example`](../.env.example) lists the required settings. Either copy it to `.env`, restrict the file to your user with `chmod 600 .env` and fill in the values, or run this Bash block to generate the same settings. The block keeps any existing `.env`; check it before continuing if one is already present.

```bash
input="$HOME/datapilot-input"                  # Git Bash: input="$(cygpath -m "$HOME/datapilot-input")"  (Compose needs C:/...)
test -e .env && echo ".env exists: keep it, or move it away deliberately" || (
  set -e
  umask 077
  command -v openssl >/dev/null
  for name in POSTGRES_PASSWORD LOADER_PASSWORD DBT_PASSWORD API_PASSWORD PIPELINE_PASSWORD; do
    value="$(openssl rand -hex 24)"
    printf '%s=%s\n' "$name" "$value"
  done > .env
  printf "PIPELINE_ARCHIVE_DIR='%s'\nOLIST_ARCHIVE='%s'\n" "$input" "$input/olist.zip" >> .env
)
```

| Variable | Used by | Rule |
| --- | --- | --- |
| `POSTGRES_PASSWORD` | Bootstrap superuser (`db`) | Distinct, 24+ characters |
| `LOADER_PASSWORD`, `DBT_PASSWORD`, `API_PASSWORD` | Workload roles created on the first start of an empty volume | Distinct, 24+ characters |
| `PIPELINE_PASSWORD` | Ledger role created by `infra/pipeline.sql`, and the pipeline supervisor | Distinct from the other four, 24+ characters, not a `replace-with-` placeholder |
| `PIPELINE_ARCHIVE_DIR` | `infra/compose.pipeline.yaml`, mounted read-only at `/archive` | Absolute directory readable by UID 65534 |
| `OLIST_ARCHIVE` | `infra/compose.olist.yaml` (manual loader only) | Absolute path of the ZIP |

Passwords are fixed when PostgreSQL first initializes the volume. Editing `.env` later does not rotate them. `.env.example` lists the same names with placeholders.

The API mounts `artifacts/forecasting-lab` read-only, and Compose will not create it (`create_host_path: false`). Create it before the first API start. `lab-publisher` (UID 65534) writes to it and reads reports from `artifacts/`:

```bash
mkdir -p artifacts/forecasting-lab
chmod 0755 artifacts artifacts/forecasting-lab && sudo chown 65534:65534 artifacts/forecasting-lab   # Linux
```

On Docker Desktop for Windows, bind-mount ownership is translated by the file-sharing layer and has not been verified for this step. `artifacts/` is ignored by Git and excluded from every image build context. Never commit it.

## 6. Initialize the database, in this order

Use one previously unused Compose project name and keep it for every later command. Keep this Bash terminal open so that the `dp` array stays defined. Every SQL file runs with stop-on-error. Run the lines one at a time, and **stop if any command exits non-zero** (`echo $?`).

```bash
export MSYS_NO_PATHCONV=1                     # harmless on Linux; required in Git Bash
set -a; . ./.env; set +a                       # puts PIPELINE_PASSWORD in this shell for the exec below
dp=(docker compose --env-file .env -p datapilot-v1 -f compose.yaml -f infra/compose.pipeline.yaml -f infra/compose.operations.yaml
    --profile tools --profile api --profile pipeline)
"${dp[@]}" config --quiet                      # static check of every service; prints nothing when valid

"${dp[@]}" up -d --wait db                     # an empty volume runs infra/bronze.sql and creates the workload roles
psql_admin=(exec -T db psql -X -U postgres -d datapilot -v ON_ERROR_STOP=1)
"${dp[@]}" "${psql_admin[@]}" < infra/silver.sql
"${dp[@]}" "${psql_admin[@]}" < infra/gold.sql
"${dp[@]}" "${psql_admin[@]}" < infra/quality.sql
"${dp[@]}" exec -T -e PIPELINE_PASSWORD db psql -X -U postgres -d datapilot -v ON_ERROR_STOP=1 < infra/pipeline.sql
"${dp[@]}" "${psql_admin[@]}" < infra/pipeline_monitor.sql
```

| Order | File | Why it must come first |
| --- | --- | --- |
| 1 | `infra/bronze.sql` | Applied automatically only on an empty volume. Creates the roles and the batch ledger |
| 2 | `infra/silver.sql` | Silver schema and dbt privileges |
| 3 | `infra/gold.sql` | Gold publication tables and the three reporting views |
| 4 | `infra/quality.sql` | `published.quality_evidence`. A publication made without it fails closed |
| 5 | `infra/pipeline.sql` | Ledger and publication fence. Reads `PIPELINE_PASSWORD` from the `exec` environment; `--env-file` alone does not supply it |
| 6 | `infra/pipeline_monitor.sql` | Monitoring views read by Operations |

`infra/copilot_role.sql` is not part of the V1 install. It belongs to the separately approved Copilot test project.

For an **existing** volume, do not reinitialize blindly. Check which of these objects already exist and read [DP06B_INTEGRATION.md](DP06B_INTEGRATION.md), [DP06D.md](DP06D.md) and [DP06D_MONITORING.md](DP06D_MONITORING.md) before applying later files. Backend CI applies each file once on an empty database. It re-applies only `pipeline_monitor.sql` and proves that repeat. `quality.sql` is documented as idempotent in its header, and [BACKEND_SILVER.md](BACKEND_SILVER.md) describes the Silver migration as repeatable. Neither of those repeats, nor any repeat of `gold.sql` or `pipeline.sql`, is tested.

## 7. Load and publish (orchestrated pipeline)

```bash
"${dp[@]}" run --build --rm --no-deps pipeline run --archive /archive/olist.zip --source olist
echo "pipeline exit: $?"                        # 0 = succeeded; any other value: stop and read the events
"${dp[@]}" run --rm --no-deps pipeline status   # latest run as JSON
```

`pipeline run` prints one JSON event per line on standard error. `run_started` carries the run number and `run_finished` its state. The data identity comes from `pipeline status` (or `pipeline status <run_id>`), never from an assumed number. Record `run_id`, `batch_id`, `state`, `outcome`, `target` (the dataset version) and `publication_attributed`. A second `run` of the same archive should succeed with outcome `already_current` and no new publication.

The pipeline first ingests Bronze, then runs `dbt build` for Silver, the Gold candidate and their tests. The publisher verifies the candidate and commits it with retained quality evidence. A successful Bronze load by itself does not make the API ready. For the first load, check `state: succeeded`, `outcome: published` and `publication_attributed: true`, then compare the reported target with the API's dataset version in section 9.

Exit codes: `0` ok, `1` failed, `2` usage or configuration, `3` busy, `4` cancelled, `5` timed out, `6` containment unconfirmed, `7` supervision lost, `8` run not found, `9` too late to cancel. `pipeline cancel <run_id>` requests cancellation. See [DP06D.md](DP06D.md).

**Manual alternative (no ledger attribution).** Load with `"${dp[@]}" -f infra/compose.olist.yaml run --build --rm warehouse`. It prints JSON containing `batch_id`, and a repeat returns `already_loaded` with the same ID. Then publish that exact ID with `"${dp[@]}" run --build --rm --no-deps silver python -m warehouse.gold <batch_id> olist`. `infra/quality.sql` must already be applied. Use either the orchestrated or the manual path for a given database, not both at once.

## 8. Generate and publish the Forecasting Lab artifact

The Lab needs a published Gold release with at least 50 complete Monday-start weeks. Olist has 110. Use a new report file name on every attempt and keep failed reports.

```bash
"${dp[@]}" build lab lab-publisher api
report="lab-report-$(date -u +%Y%m%dT%H%M%SZ).json"
"${dp[@]}" run -T --rm --no-deps lab > "artifacts/$report"
echo "lab exit: $?"                             # stop unless 0
chmod 0644 "artifacts/$report"                  # the publisher (UID 65534) must be able to read it
"${dp[@]}" run -T --rm --no-deps lab-publisher "/input/$report"
```

The evaluator image has its own frozen runtime, which must match `lab/v2_provenance.json` exactly. The publisher rejects a report whose packages, Python, machine, settings, evaluator revision or Gold identity differ. On success it prints `bytes`, `run_id` and `revision_sha256` and atomically replaces `artifacts/forecasting-lab/current.json`. Without that file, the Lab routes answer 503 and the workspace shows that no publication exists. Method and results: [FORECASTING_LAB.md](FORECASTING_LAB.md). Artifact rules: [FORECASTING_LAB_API.md](FORECASTING_LAB_API.md).

## 9. Start and check the API

```bash
"${dp[@]}" up -d --no-deps api
curl -fsS http://127.0.0.1:8000/openapi.json -o /dev/null
curl -fsS http://127.0.0.1:8000/api/v1/dataset
curl -fsS http://127.0.0.1:8000/api/v1/forecasting-lab/comparison > /dev/null && echo "lab ok"
curl -fsS -H 'Origin: http://127.0.0.1:5173' http://127.0.0.1:8000/api/v1/operations/health > /dev/null && echo "operations ok"
```

`infra/compose.operations.yaml` sets `OPERATIONS_API=enabled`, which turns on the two read-only Operations routes used by Engineering and Monitoring. Leave that file out of `dp` to keep them disabled (404). Operations accepts only requests carrying exactly one allowed `Origin`. The API serves its contract at `/openapi.json`.

| What responds | What to check next |
| --- | --- |
| Only `/openapi.json` | FastAPI is running. Check the pipeline status and Gold publication before treating the platform as ready. |
| Dataset returns the expected version | Gold is visible. Check Lab publication and the Operations origin request separately. |
| Lab comparison returns 503 | Publish a report bound to the current Gold version. Check the evaluator manifest and mount if the publisher rejected the report. |
| Operations returns 404 or rejects the origin | Use the Operations overlay and the documented browser origin. |
| All probes pass | Open the real-mode frontend. Check that the dashboard shows the Olist publication, Lab shows historical results, and Engineering and Monitoring read Operations. Copilot should still display **Not enabled**. |

## 10. Build and serve the frontend

```bash
cd frontend
npm ci
printf 'VITE_API_MODE=real\nVITE_API_BASE_URL=http://127.0.0.1:8000\n' > .env
npm run typecheck && npm run lint && npm test && npm run build
npm run preview -- --host 127.0.0.1 --port 5173 --strictPort
```

Open `http://127.0.0.1:5173/` for the landing page and `http://127.0.0.1:5173/app#overview` for the application. `vite preview` serves `/app` with an SPA fallback. For the synthetic mock demonstration, which needs no backend, set `VITE_API_MODE=mock` and rebuild, or use `npm run dev -- --host 127.0.0.1 --port 5173 --strictPort`. Mode switches only take effect after a rebuild or restart. [DEMO.md](DEMO.md) describes what each workspace should show in each mode.

The `printf` command above replaces `frontend/.env`. If you already have local settings, edit only those two keys. For the complete frontend suite including generated API contract examples, use the [frontend test instructions](../frontend/README.md). For backend integration tests, follow the database and suite order in the [warehouse and API CI workflow](../.github/workflows/bronze.yml) with a distinct disposable Compose project and synthetic fixtures. Use the shipped API probes above to verify your Olist installation.

## 11. Stop, restart and reset

```bash
"${dp[@]}" stop                  # keep everything
"${dp[@]}" up -d --wait db && "${dp[@]}" up -d --no-deps api   # restart
"${dp[@]}" down                  # remove containers, keep the database volume
```

Press **Ctrl+C** in the frontend terminal first, then run the Compose commands from the repository root. In a new Bash session, restore the `dp` array from section 6 without reapplying SQL. Keep `.env`, the Docker volume and `artifacts/forecasting-lab` for restart. `down -v` erases the database volume and its publications. Use a new Compose project for a fresh rehearsal.

## 12. Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| `Set a local ... password` during `config` | A variable is missing from `.env` or misspelled |
| `bind source path does not exist` for the API | `artifacts/forecasting-lab` was not created (section 5) |
| Pipeline exits `2` with `unsupported_runtime` or `config_error` | Not run through the `pipeline` service, or passwords not distinct |
| Publication rejected for the quality inventory or revision | CRLF bytes on disk; repeat the section 3 check |
| Overview shows "unavailable" | No publication yet, or the database is stopped |
| Lab shows no publication | Section 8 not run, or the artifact belongs to an older Gold release |
| Engineering and Monitoring say Operations is disabled | `infra/compose.operations.yaml` not used when the API was created |
| Browser CORS errors | The page is not served from `127.0.0.1:5173` or `localhost:5173` |
| Vite fails to start on minimal Ubuntu | Install `libatomic1` and check `node --version` against `frontend/.node-version` |
| Cold build fails at npm, Docker Hub, pip or apt | Check connectivity, registry limits and availability of the pinned versions before retrying. Record any dependency that has disappeared rather than replacing it silently |
| PostgreSQL rejects passwords after editing `.env` | The existing volume retains the credentials it was initialized with. Restore the matching settings or use a new project for a fresh database |
