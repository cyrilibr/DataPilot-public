# V1 release record and acceptance

This page defines what must be recorded for a V1 release and how the candidate is accepted. Nothing on it is a result. Results go into a separate release record for one exact commit. A commit cannot contain its own SHA, so a record lives outside the tree of the commit it describes. The record of V1.0.0, added to the tree after the release, is [RELEASE_RECORD_V1.md](RELEASE_RECORD_V1.md).

**Current state.** V1.0.0 (commit `9314a3f`, tag `v1.0.0`) was released on 2026-12-21 after this procedure was followed: CI on the exact commit, a clean-install rehearsal on a WSL2-hosted Linux Docker Engine (15 of 15 checks, one minor gap), the private runtime-acceptance harness, and an independent audit. The owner accepted three waivers: W1 (WSL2-hosted Linux Docker Engine, not bare-metal), W2 (no tested Windows installation path) and W3 (the Olist end-to-end Lab run instead of a synthetic 50-week run). Details: [RELEASE_RECORD_V1.md](RELEASE_RECORD_V1.md). The text below is the procedure, not a result. Where it says a check is required, V1.0.0 met it as recorded, subject to the waivers.

## 1. Bill of materials

Generate it from Git objects, never by hand:

```bash
python3 tools/release_bom.py <candidate-sha> --merges-since 472a6900a348b2641f15a5ae7fe89772ae7f4bee > bom.json
```

| Section | Contents | Source |
| --- | --- | --- |
| `commit`, `tree`, `parents`, `merges` | Candidate identity, and every merge since the original main baseline with its parents. This includes the integration merge `4f7bb58` (backend `209398b`, frontend `94f9488`) | Git |
| `canonical.gold_revision` | `warehouse.gold.revision()` over the 37 committed inputs. It is part of every dataset version | Git blobs |
| `canonical.evaluator_revision_sha256` and `evaluator_matches_provenance` | The Lab evaluator hash, which must equal `lab/v2_provenance.json` | Git blobs |
| `canonical.quality_inventories_identical` and `canonical.sha256` | Both quality inventories, the contract, the Lab artifact schema, the provenance lock, `.gitattributes` | Git blobs |
| `dependencies_sha256` | Every Python requirement lock, plus `frontend/package.json` and `package-lock.json` | Git blobs |
| `runtimes` | Frozen Lab Python, machine and protocol commit, Node version, digest-pinned base images (`python:3.12-slim`, `postgres:16-alpine`) | Git blobs |
| `to_be_recorded` | Always `null` from the tool (checked by `python3 -m unittest -q tools/test_release_bom.py`, run at release time). Fill these only from real evidence: built image IDs, CI run URLs, the rehearsal report, the dataset archive SHA-256, the published Lab `run_id`, the tag | Build, CI, rehearsal |

At `4f7bb58` the tool reports Gold revision `410f1773…`, evaluator revision `66b9ad49…` (matches provenance), and both inventories `38b69326…`. These are the accepted V1 identities. A release must not change them without an explicit, reviewed republication decision.

Keep local paths, private capture locations, archive contents, credentials and raw logs out of the published record.

## 2. CI on the candidate

- **Backend** (`.github/workflows/bronze.yml`) runs on every push and pull request.
- **Frontend** (`.github/workflows/frontend-ci.yml`) runs on pull requests touching `frontend/**`, `contracts/openapi.yaml`, `tools/**`, `backend/requirements.txt` or the workflow itself. On pushes it runs only for `main` and `feat/frontend`.
- A pull request from `release/v1-candidate` to `main` therefore runs both, because GitHub evaluates PR path filters against the whole PR diff. A `pull_request` run tests GitHub's merge commit (`refs/pull/N/merge`), not the branch head. Record both run URLs, the tested merge commit, and confirm its tree equals the candidate's tree (`git rev-parse <sha>^{tree}`). That holds while `main` is still `472a690`.
- **Contract parity.** Frontend CI extracts every response example from `contracts/openapi.yaml`, using the backend's YAML reader and PyYAML pin, into runner temp. `frontend/src/api/contract-parity.test.ts` then runs the production parsers over those examples. It fails when an example is rejected, when the contract gains or loses an example, or when the Copilot replay fixtures drift. The Forecasting Lab routes have no contract examples, so they are not covered. A plain local `npm test` skips it. The exact command for the complete suite with generated examples is in [frontend/README.md](../frontend/README.md).

## 3. Clean-install rehearsal (required before any tag)

Run [INSTALL.md](INSTALL.md) exactly as written, on a new machine or VM with an empty, dedicated Docker daemon, no existing DataPilot volumes, images or artifacts, and a fresh clone of the candidate SHA. Record each step's command, exit status and duration. Preserve failures, and never edit the guide mid-run without noting it.

| # | Check | Pass condition |
| --- | --- | --- |
| 1 | Checkout | `git rev-parse HEAD` equals the candidate. The section 3 LF check prints nothing |
| 2 | Static config | `config --quiet` exits 0 |
| 3 | Migrations | All six files apply with exit 0, in the documented order |
| 4 | Orchestrated publication | `pipeline run` exits 0. `status` shows `succeeded` with a `batch_id` and `publication_attributed: true` |
| 5 | Repeat | A second `run` succeeds with outcome `already_current` and no new publication |
| 6 | Identity | `/api/v1/dataset` shows `source: olist`, and the dataset version embeds the archive SHA-256 and Gold revision `410f1773…` |
| 7 | Quality | `/api/v1/quality` reports retained evidence for the publication |
| 8 | Lab | `lab` exits 0 and `lab-publisher` prints a `run_id`. The comparison route returns 200, and all 7 models × 2 splits of backtests return 200 |
| 9 | Lab fail-closed | A report with an added package, altered settings or a stale Gold identity is rejected, and the previous artifact survives |
| 10 | Operations | With the override, both routes return 200 for an allowed Origin. Without it, they return 404 |
| 11 | Frontend real mode | All seven workspaces load from `127.0.0.1:5173` and `localhost:5173`. Copilot shows "Not enabled" |
| 12 | Frontend mock mode | All seven workspaces render synthetic data. `?copilot=fixture` replays. No request leaves the browser |
| 13 | Expected unavailable states | Before step 8 the Lab shows no publication. Without the override, Operations shows disabled. Stopping `db` makes the Overview show unavailable with Retry |
| 14 | Latency | Cold and warm Operations latency on both origins is measured and compared with the 30-second deadline |
| 15 | Restart | `stop` then `up` preserves the publication and the Lab artifact |

Repeat the rehearsal on Windows (WSL 2, and Git Bash if that path is to be supported) as well as Linux, and record each separately. A Windows rehearsal must also show the CRLF refresh in INSTALL section 3 working on an older checkout. **Not run for V1.0.0** (waiver W2): the Windows installation paths are untested guidance.

## 4. Runtime acceptance (separately authorized)

- The stock monitoring acceptance harness (`infra/dp06d_monitor_acceptance.py`), driven by the corrected private wrapper on a native Linux Docker Engine, with host process-namespace observation. On Windows the documented outcome is INCOMPLETE, never PASSED.
- The role-boundary SQL checks run by backend CI (`tests/*_boundary.sql`).
- A functional Lab publication, as in step 8 above, on a valid synthetic history of 50+ weeks, and separately on an authorized Olist copy for any historical accuracy claim.

## 5. Release decision

Release only after:
- both CI suites have passed on the same SHA;
- the Linux rehearsal has passed, and any Windows path that is to be claimed has passed too;
- runtime acceptance has passed, or the owner has explicitly waived the named gaps;
- the bill of materials has been generated;
- the audit blockers have been re-audited.

Then the owner tags the reviewed commit. Main promotion is a separate decision. Remaining known limitations for a limited local V1:
- live Copilot not activated;
- Operations latency was measured at release (first request 533 to 590 ms, warm 1.2 to 4.5 ms, against the 30-second deadline), on one WSL2-hosted rehearsal host;
- no authentication, so loopback only;
- Lab results are historical only;
- assistive-technology testing not done;
- a future cold build can fail with no change in the repository, because pinned wheels and the Lab's Debian package `libgomp1=14.2.0-19` are fetched from live indexes. Keep the built images for any rebuild that must reproduce a release.
