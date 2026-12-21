# DataPilot V1.0.0 release record

The sanitized record of the V1.0.0 release, approved by the owner on 2026-12-21. It holds no local paths, credentials, archive contents or raw logs. It lives in the tree only after the release, because a commit cannot contain its own SHA. The release commit itself does not contain this page. The process it followed is defined in [RELEASE.md](RELEASE.md).

**Status.** V1.0.0 is a *limited local release*: released and locally qualified on an isolated Linux Docker Engine on WSL2, for one trusted user on one workstation. It is not production software.

## Identity

- Release commit `9314a3f2d0b8bebec11c43023d732a854fbd9b7b`, tree `a2788a7f5c55c0894a3c2849e2213daa829b664d`. Annotated tag `v1.0.0` points to it.
- Baseline `main` was `472a6900a348b2641f15a5ae7fe89772ae7f4bee`, an ancestor. Promotion was a fast-forward with no force push and no new merge commit.
- Integration merge `4f7bb58a9893ecbfabb4e0d1ea7981edddc48d1b` preserves backend `209398b34f1e5a6c39a48262fe9363eaea083e2f` and frontend `94f948816eb70c341c364fe56ec7dbd334d764d9`. Both histories remain in the private engineering repository. The portfolio snapshot has an independent history.

## Bill of materials

Generated from Git objects with `tools/release_bom.py`.

- Gold revision `410f1773f31032d469c8859bfe99e0561c7652ba1f5ffafd950db3a2bdbaa73b` over 37 inputs.
- Lab evaluator revision `66b9ad493f28ff076e5a2bb7a3e904a17ee8c9c3c95c524fc4372e1e42b1aae5`, which equals `lab/v2_provenance.json`.
- Both quality inventories are byte-identical.
- Runtimes: Lab Python 3.12.16 on x86-64, benchmark protocol commit `f5568540`, Node 26.14.0, digest-pinned `python:3.12-slim` and `postgres:16-alpine`.
- Dataset archive SHA-256 `967e41e04fc306fe604e2a693f488995a8b41e5047418f8a5c8e4abd6deca784` (an owner-acquired Olist copy, not distributed).
- Published Lab run `389b72ba41a7baa7fc13fbd5a418dbdf3e75c55c0325fea69db991330aeba59c`. The results are historical evaluation only.

## CI on the exact commit

| Run | Event | Result |
| --- | --- | --- |
| Frontend CI 50693584249 | pull request | success, 622 tests |
| Warehouse, API and forecast checks 50693584152 | pull request | success, 1,404 passed, 1 skipped |
| Warehouse, API and forecast checks 50693579234 | push | success, same counts |
| Frontend CI 50790788177 | push to `main` after promotion | success, 622 tests, 42 contract examples |
| Warehouse, API and forecast checks 50790788207 | push to `main` after promotion | success, 1,404 passed, 1 skipped |

Both pull-request runs tested a merge commit whose tree equals the release tree.

## Acceptance performed

- **Clean-install rehearsal** of [INSTALL.md](INSTALL.md): Ubuntu 24.04.5 on the WSL2 kernel, a dedicated Docker Engine with an empty data root, and a fresh clone of the release commit. All 15 checks of RELEASE section 3 passed except a minor gap in check 13 (the Lab-before-publication state was verified at the API, not in the browser UI). Deviations: `libatomic1` had to be installed for Node on a minimal root file system, and the clone came from a local mirror with the SHA verified.
- **Measured:** the first Operations request took 533 to 590 ms and warm requests 1.2 to 4.5 ms on both browser origins, against a 30-second deadline. A restart preserved the publication and the Lab artifact. A failed replacement left the publication unchanged.
- **Test suites:** backend 1,404 passed and 1 skipped. Frontend 622 passed, including 43 contract-parity tests. Database role-boundary SQL passed.
- **Runtime acceptance:** the corrected private monitoring harness passed (60 of 60 underlying checks and 256 supplemental checks, no failures). The host process namespace was observed. Both mandatory browser observations were verified and attested by the owner.
- **Independent audit (read-only):** all nine findings of the earlier audit are resolved and the three blockers (Windows line endings, Lab manifest rejection, setup omissions) are closed with runtime evidence. Four findings were verified by unit tests only, without a new browser or assistive-technology recheck.

## Owner decisions

- **W1.** The WSL2-hosted Linux Docker Engine is accepted as the Linux platform for the rehearsal and runtime acceptance. It is not bare-metal.
- **W2.** V1 does not claim a tested Windows (Docker Desktop or Git Bash) installation path. Those sections of INSTALL are untested guidance.
- **W3.** The synthetic 50-week end-to-end Lab publication was not run. The Olist end-to-end publication and the CI component tests were accepted instead, together with the minor gap in check 13.
- The limited local V1 release was approved.

## Known limitations

- The live Copilot is not activated. The workspace shows "Not enabled" and sends nothing.
- No authentication. Loopback only. Host and Origin filtering is not authentication.
- Lab results are historical only, with no operational forecast and no calibration claim.
- Assistive-technology and non-Chromium browser testing were not done.
- No test kills the pipeline while its publication transaction is open.
- Cold builds fetch pinned wheels, the Debian package `libgomp1=14.2.0-19` and npm packages from live indexes and may fail later without a repository change.
- On a 16 GiB host with a roughly 7.8 GiB Linux VM, builds and the full test suite pushed available host memory to about 185 MiB without failure. Close other workloads.
- The original V1.0.0 release shipped without a code licence. The later portfolio source snapshot carries its own [MIT licence](../LICENSE) and [third-party notices](../THIRD_PARTY_NOTICES.md).

## Documentation errata

Five documentation errors were found in the independent audit (D1 to D5). They were corrected in a documentation-only change after the release, so the tagged tree still contains the original wording:

| ID | Error in the tagged tree | Correction |
| --- | --- | --- |
| D1 | `RELEASE.md` "Current state" said nothing had been run. `README.md` and `INSTALL.md` said the procedure was unrehearsed | Updated to the recorded outcome |
| D2 | `RELEASE.md` and `DEMO.md` listed Operations latency as unmeasured | Measured values recorded |
| D3 | Docs said the Copilot shows "not connected" | The UI says "Not enabled". Docs now match |
| D4 | `INSTALL.md` omitted `libatomic1`, which Node needs on a minimal Linux image | Added |
| D5 | Windows paths read as supported although unrehearsed | Marked untested guidance |
