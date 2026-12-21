# AI Copilot workspace: integration boundaries (DP-05E.5)

Baseline `8efc2ef`. Frontend only. Live activation of the Copilot is **NO-GO** (backend DP-05B.5-A) and hosted inference is not authorized. This workspace represents that state and is ready to be connected later. It sends no Copilot request.

## What is confirmed and what is not

| Item | Status | Source |
|---|---|---|
| Deterministic turn: `POST /api/v1/copilot/turns`, header `X-DataPilot-Copilot: 1`, body `{question, expected_dataset_version, range}`, three response statuses and an error envelope | Contract exists | `contracts/openapi.yaml` (authoritative), first published as `docs/DP05A.openapi.json` 0.2.0, and `docs/DP05A_COPILOT.md` |
| The same route in `contracts/openapi.yaml` | **Present** in the V1 release candidate, which integrates the backend contract. (This row originally recorded it as absent from the frontend branch at `8efc2ef`.) Its four 200 response examples equal those in `docs/DP05A.openapi.json` | Frontend CI checks the mock replay fixtures against them (`src/api/contract-parity.test.ts`) |
| Frontend types for the turn | Written from the backend contract in `src/api/copilot-types.ts` | Type drift against `contracts/openapi.yaml` is not checked automatically. Only the four examples are |
| Runtime validation of a Copilot response | **Not written.** No transport exists to receive one. Add it with the transport (validate the whole envelope, as `validated()` does for GETs) | |
| Assisted interpretation, confirmation, proposal ID, session capability header | **No contract.** The design is described in prose only (`DP05A_COPILOT.md`, Future opt-in interpretation). The UI has no confirm, edit or cancel-proposal control and no executable action | Needs a separately reviewed contract revision |
| A way to ask whether the Copilot is enabled | **Absent.** The contract has no capability probe, so the frontend cannot know without POSTing. "Enabled" is therefore a build-time fact: whoever connects a `CopilotApi` | |
| Browser POST with a custom header | `ARCHITECTURE.md` allows GET across origins only. A POST with `X-DataPilot-Copilot` needs a preflight and a CORS change on the backend | Backend decision |

## How it is built

- `CopilotApi` (`src/api/copilot-types.ts`) is the whole seam: `ask(turn, signal)` returns a `CopilotResponse` or throws `CopilotError`. `origin` is `'fixture'` or `'live'`.
- `App` takes an optional `copilot` prop. Absent means not enabled: the composer can be drafted in, Ask is `aria-disabled`, nothing is sent. `createApi` supplies a fixture API only for `VITE_API_MODE=mock` plus `?copilot=fixture`. Real mode never does.
- **No transport code exists**: no `fetch` to a Copilot route, no header, no HTTP client. To activate, a future issue adds `createHttpCopilotApi(base)` returning `origin: 'live'`, validates its responses, and passes it to `App`. The renderer needs no change.
- The workspace reads `GET /api/v1/dataset` for its scope (version, source, default interval). In fixture mode the recorded responses carry their own dataset and interval and say so.
- History is in memory only (five turns, one in flight, cancellable). Nothing is stored or put in the URL. A 409 asks for a reload and a new question; nothing is re-run automatically.

## Fixtures (`src/mock/copilot.ts`)

- `CONTRACT_EXAMPLES`: the contract's answered, clarification, rejected and null-ratio responses, verbatim.
- `ILLUSTRATIVE`: a daily GMV series and a tied, truncated ranking. Their figures are the backend evaluation protocol's cases Q13 and Q15 on dataset `synthetic-s1`. Their SQL is copied from the backend's closed registry (`backend/copilot_sql.py`), not invented. They are constructed responses and are labelled as such on screen.
- All are typed with `satisfies`, so a contract drift in a field fails `tsc`. The fixture API matches questions by the grammar's normalisation only. It is not a grammar and answers nothing else.
- Suggested questions (`lib/copilot.ts`) are copied from the backend protocol's cases expected to answer (Q01 to Q16). They were not run against a live Copilot.

## Known limitations

- Every question uses the dataset's `default_range`. There is no interval control, yet the contract treats the selected dates as authoritative. Activation needs one; `Filters` can be reused.
- No runtime validation of Copilot responses (see above).

## Decisions to confirm

- The navigation and command menu still tag AI Copilot "Planned" (`WORKSPACES.live` is unchanged). That stays true while activation is NO-GO. Revisit the wording when a Copilot is connected.

## Not verified

- No live Copilot was called, by design. Nothing in this checkpoint shows the real route's behaviour, CORS behaviour or response bytes.
- Screen readers, Firefox and Safari were not run. Keyboard behaviour and focus were checked in Chromium and in jsdom tests.
