# DataPilot frontend

React 19, TypeScript, Vite, Tailwind CSS v4, Recharts and Motion. Node 26.14.0 (`.node-version`).

Every API response is checked at runtime by hand-written validators (`src/api/*validate.ts`) that mirror `../contracts/openapi.yaml`, the authoritative backend contract. Frontend CI runs those production parsers over every response example in that contract (`src/api/contract-parity.test.ts`, with input generated in CI by `../tools/contract_examples.py`). No copy of the contract is kept here.

```
npm ci                 # use `npm install` only when changing dependencies
cp .env.example .env   # VITE_API_MODE=mock (default) | real, VITE_API_BASE_URL=http://127.0.0.1:8000
npm run dev -- --host 127.0.0.1 --port 5173 --strictPort
npm run typecheck && npm run lint && npm test && npm run build
npm run build:offline  # the whole mock frontend in one HTML file, see ../docs/OFFLINE_DEMO.md
```

**Complete suite, as CI runs it.** A plain `npm test` skips the contract parity test, because its input is generated rather than committed. From the repository root, with Python 3.12 and the backend's PyYAML pin (`PyYAML==6.0.4`, `backend/requirements.txt`):

```bash
out="$(mktemp -d)/contract-examples.json"
python3 tools/contract_examples.py "$out"
(cd frontend && DATAPILOT_CONTRACT_EXAMPLES="$out" CI=true npm test)
```

`CI=true` makes the parity test mandatory: it fails if the file is missing instead of skipping. The output file must not exist yet, because the extractor never overwrites.

All seven workspaces are implemented: Executive overview, Forecasting Lab, AI Copilot, Data Engineering Studio, Data Quality Center, System Monitoring and Data Catalog. In **mock** mode they show labelled synthetic fixtures and need no backend. In **real** mode they call the local API and never fall back to fixtures. Serve from port 5173 on `127.0.0.1` or `localhost`, because the API allows only those browser origins.

- Mock mode accepts `?scenario=...` on `/app` to preview failure, outage, empty and loading states, for example `/app?scenario=slow#overview`. [docs/DEMO.md](../docs/DEMO.md) lists the scenarios per workspace.
- `?copilot=fixture` (mock mode only) replays recorded Copilot responses. Real mode never connects a Copilot: no Copilot transport exists, and live activation is not approved.
- Engineering and Monitoring need the API started with Operations enabled. Each Operations request has a 30-second deadline.
- Add `?still` to any page for screenshots: every animation shows its final state. It is never inferred from the browser.

Full-stack setup: [docs/INSTALL.md](../docs/INSTALL.md).
