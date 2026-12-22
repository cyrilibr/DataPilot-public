# Offline demo: one HTML file

`DataPilot-Demo.html` is the V1 frontend in mock mode, packed into one file. Download it, double-click it, and the landing page and all seven workspaces open in the browser. It needs no server, installation or connection.

It is the same React application as the standard build, on the same synthetic fixtures. It is not connected to a backend. **About this demo**, in the landing navigation and footer and in the workspace sidebar, says what is synthetic, recorded, precomputed or simulated, opens the loading, empty, degraded, running and error states, and links to the repository and installation guide.

## Build and test

From `frontend/`, with Node 26.14.0:

```
npm ci
npm run build:offline                             # dist-offline/DataPilot-Demo.html and its .sha256; prints size and checksum
npx playwright install chromium firefox webkit    # once
npm run test:offline                              # opens the built file over file://, network off
```

Set `DATAPILOT_SHOTS=<folder>` when running the tests to save review screenshots there. The tests also build and serve the standard frontend on port 4179 to compare the two.

The [frontend workflow](../.github/workflows/frontend-ci.yml) builds the file from the lockfile, reports its size and checksum, keeps it as a run artifact, and runs the same tests in Chromium, Firefox and WebKit on Linux. The [verification report](offline-demo/VERIFICATION.md) has the results recorded before release.

On one operating system, the same sources and lockfile give the same bytes, from a CRLF or LF checkout and from any folder. Builds on Windows and Linux have the same size but different checksums: Tailwind rounds the last digit of three colour values differently. The difference is far too small to see. Compare a download with the checksum published next to it. Variables named `VITE_*` do not reach this build, so a local `.env` cannot switch it to the real API.

## How it works

| Part | File |
| --- | --- |
| Bundling and inlining | `frontend/vite.offline.config.ts` |
| Links that work without a server | `frontend/src/lib/links.ts` |
| About dialog | `frontend/src/components/OfflineDemo.tsx` |
| Acceptance tests | `frontend/offline/` |

- **One script.** Browsers refuse external module scripts on `file://`. Rolldown's `codeSplitting: false` folds every dynamic import into one chunk, and a small plugin puts it in the page as an inline module, with the stylesheet, the fonts (as data URLs) and the licence texts.
- **Routing.** The standard build separates the landing from the workspaces by path (`/app`), which a file does not have. The demo uses `?app`. Workspaces already used hash routes, so filters, selections, refresh and Back work unchanged. The Copilot replay is always on.
- **No requests.** A Content Security Policy in the page blocks every connection and external resource. The unused HTTP client, including its default `http://localhost:8000` address, is still in the bundle but is never called in mock mode.
- **Standard build.** `OFFLINE` is a build-time constant, so the dialog is removed from the standard bundle. Its stylesheet is byte-identical to the one before this change. Its JavaScript changes in three small ways: the link helper, an empty slot where each offline element would go, and the names the minifier chose.

## Alternatives not chosen

- **vite-plugin-singlefile** supports Vite 8 and would work. Vite already does the hard part, and the project still needs its own step for licences, the security policy and stable line endings, so the plugin would add a dependency without removing that code.
- **A separate post-build script** would have to find and rewrite chunks that Vite can simply not create.
- **A hash or memory router** would replace routing that already works. Memory routing would also lose refresh and Back.
- **A classic (non-module) script** also works on `file://`, but changes scope and timing for no gain. Inline modules passed in all three engines.

## Limits

- "Copy link to this view" copies a `file://` address, which only works on the same computer.
- The theme choice is stored per file. If a browser blocks storage, the theme still switches but is not remembered.
- Phone layouts were tested at 390×844 in desktop browser engines, not on a phone. Mobile browsers and mail apps may preview a downloaded HTML file without running it. A computer is the intended target.
- Only the scripted Copilot questions are answered.
- In the workspaces, the accessible names of the search button and of some Forecasting Lab controls do not contain their full visible text, which can affect voice control (WCAG 2.5.3). The standard V1 frontend has the same issue.
