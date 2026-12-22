# Offline demo: verification report

2026-12-22, Windows 11, Node 26.14.0, Vite 8.4.2, Playwright 1.66.1. Run on a local computer, on the sources of the pull request that added the demo, based on `113ffcd`.

| | |
| --- | --- |
| File | `frontend/dist-offline/DataPilot-Demo.html` |
| Size | 1,745,852 bytes (about 503 kB gzipped) |
| SHA-256 | `b4f71bed1aa7278a831c7d4c2adad96a3d1aaacb7507ff52af6334fb82c07c5c` |

## Offline acceptance: 71 passed, 0 failed, 4 skipped

There are 25 tests per engine. The 4 skipped are the screenshot tests, which run in Chromium only. Each run opens a copy of the built file, alone in a folder named like a repeated download, over `file://` with the network off. Any other request, uncaught exception, console error or console warning fails the test.

| Checked | Chromium 161 | Firefox 162 | WebKit 27.2 |
| --- | --- | --- | --- |
| Landing, scripted answer, every link, Back | Pass | Pass | Pass |
| Seven workspaces by sidebar, refresh, Back | Pass | Pass | Pass |
| Overview: ranges, granularity, metric, tooltip, table paging, evidence | Pass | Pass | Pass |
| Forecasting: model, horizon metric, fold, split, evidence, state after refresh | Pass | Pass | Pass |
| Copilot: recorded answer, refusal, evidence and SQL | Pass | Pass | Pass |
| Engineering: run inspector, filter, run-in-progress scenario | Pass | Pass | Pass |
| Quality: dimension filter narrows to 9 checks, check inspector, second view | Pass | Pass | Pass |
| Monitoring: evidence, link to Quality | Pass | Pass | Pass |
| Catalog: search, details, lineage, Back | Pass | Pass | Pass |
| Loading, empty, degraded and error states | Pass | Pass | Pass |
| Light and dark theme, kept after refresh | Pass | Pass | Pass |
| Keyboard: command menu, focus | Pass | Pass | Pass |
| About dialog, disclosures, licences, project links, leaving a simulated state | Pass | Pass | Pass |
| Embedded font loaded | Pass | Pass | Pass |
| 390×844: landing, drawer, all workspaces, evidence sheet, no sideways scrolling | Pass | Pass | Pass |
| Same text as the standard build, seven workspaces | Pass | Pass | Pass |
| Same pixels as the standard build: main area of the seven workspaces, 1440×900, light theme, animations frozen | Pass | Not compared | Not compared |
| No local path or companion file reference | Pass | Pass | Pass |

The network check was itself tested by adding forbidden loads to the page. A remote fetch, a remote image and a missing local script were caught in all three engines. A missing local image was caught in Chromium and WebKit, but Firefox did not report it.

Table sorting is not tested because V1 has no sort controls. Tables are filtered and paged, and that is tested.

Installed Google Chrome 158 also opened the landing and all seven workspaces with an empty console.

## Accessibility scan

axe-core, WCAG 2.0 to 2.2 A and AA rules, in Chromium: the landing, the About dialog and the seven workspaces, in both themes, at 1440 and 390 pixels wide (36 combinations). The landing and the dialog had no violations. The only rule that failed was `label-content-name-mismatch`, in the desktop workspaces: the search button on each page and controls in the Forecasting Lab. Those controls are unchanged from V1. This was a one-time scan and is not part of the test suite.

## Regression checks on the standard frontend

| Check | Result |
| --- | --- |
| Typecheck, lint | Pass |
| Unit suite with contract parity (`CI=true`) | 622 passed, 0 skipped, 31 files |
| Standard production build | Pass |
| Standard stylesheet | Byte-identical to the build of `113ffcd` |
| Standard JavaScript | Not byte-identical: link helper, an empty slot where each offline element would go, and different minified names. No offline text or repository link in it |

## Reproducibility

An LF copy of the sources in another folder, with a `.env` that set `VITE_API_MODE=real`, gave the same SHA-256 as the CRLF checkout. Both ran on one Windows computer with the same installed packages.

The Linux build in CI has the same size and another SHA-256, `c918b46fdec071082b8c67edfff8239eddfa3537c60751cd66e1f6629c87a049`. A comparison of the two files found three different characters, each the last digit of an `oklab()` colour value in the stylesheet (for example `-.00476401` and `-.00476402`). The scripts, markup, data and licences are identical.

## Not tested

- The landing page was tested for function in all three engines, but not compared with the standard build pixel by pixel.
- Safari itself (WebKit is its engine, not the product), and any phone or tablet. Microsoft Edge 159 had only a short check on Windows: the landing page, the seven workspaces and an empty console.
- Screen readers.
- macOS, for the build or the file. On Linux, only the automated tests in CI ran.
- The two GitHub links were checked as addresses, not opened from the file.
