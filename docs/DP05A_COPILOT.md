# DP-05A.1 · Guarded historical Copilot

Frozen design on `feat/backend`, baseline `5b9ac89f2cd8ddd43e37646154a9241f5d4e9469`. No runtime, grant, deployment, experiment or served contract change. See the [security boundary](DP05A_SECURITY.md), [standalone OpenAPI](DP05A.openapi.json) and [offline protocol](DP05A_EVALUATION.md).

## Decision

Ship the deterministic grammar first. It independently produces a closed, one-metric plan and can answer with inference completely disabled. The server verifies one of six analytical templates, binds typed values and computes the claims. A later opt-in interpreter can propose plans for unfamiliar phrasing. Only an independently verified request or an explicitly confirmed interpretation may enter the executor.

| Option | Useful capability | Trust and cost |
| --- | --- | --- |
| Closed plans compiled to SQL | A finite set covers totals, trends and category rankings. Eligibility, rounding and sorting are testable per shape. | New expressions need a catalog change, template review and fixtures. A structurally legal wrong metric still needs independent intent checks. Recommended. |
| Model writes SQL, strict AST gate | Could express more novel filters and analyses. | Must handle arbitrary parser input, name scopes, overloads, implicit casts, cost and grain independently. Even valid SQL can weight an average incorrectly. Restricting it to the same trees adds no useful capability here. No raw SQL lane, including admin, retry or offline mode. |

### Parser choice

Select [SQLGlot 28.10.1](https://pypi.org/project/sqlglot/28.10.1/) as the sole proposed parser pin, `sqlglot==28.10.1` without extras. The tagged [MIT license](https://github.com/tobymao/sqlglot/blob/v28.10.1/LICENSE), [Python ≥3.9 metadata](https://github.com/tobymao/sqlglot/blob/v28.10.1/pyproject.toml) and [PostgreSQL dialect](https://github.com/tobymao/sqlglot/blob/v28.10.1/sqlglot/dialects/postgres.py) support this choice for the [Python 3.12 slim target](../infra/warehouse.Dockerfile). PyPI lists `sqlglot-28.10.1-py3-none-any.whl` with SHA-256 `214aef51fd4ce16407022f81cfc80c173409dab6d0f6ae18c52b43f43b31d4dd`. Recheck artifact hash, advisories, MIT notice and dependency compatibility before adoption. These are metadata checks only.

[pglast v6](https://github.com/lelit/pglast) offers closer PostgreSQL 16 grammar fidelity through libpg_query, with native packaging and [GPL licensing](https://pypi.org/project/pglast/6.17/). The finite registry makes SQLGlot's portable parser practical. Its normalized AST can collapse distinct spellings and cannot prove database name or overload resolution. Exact bytes are mandatory even when trees compare equal. Verify every template on **both** the pinned parser and actual PostgreSQL 16 in the target images before enabling. Block incompatible syntax for review. No transpilation, AST-to-SQL regeneration, second parser or fallback. Reuse existing FastAPI, Pydantic and psycopg pins and standard-library Decimal.

## Standalone execution and later interpretation

1. Load `GET /api/v1/dataset`. Submit an opaque expected version and explicit half-open dates with every POST. Validate transport, admission, JSON and date syntax first. No question in a URL or transcript concatenation. The frozen request accepts no SQL, plan, mode, confirmation or provider override.
2. Grammar `en-1` normalizes case, whitespace and final question mark. Require full consumption of one catalog metric or its display name with optional “show”, “what was” or “how many”, optionally “by day/week/month”, or “top N categories by GMV/items sold”. Include “orders were placed”, “merchandise orders”, “GMV”, “freight”, “AOV”, “cancellation rate”, “average delivery hours”, “on-time rate” and “average review score” as exact aliases. Allow a matching ISO interval only. Selected dates are authoritative. Clarify conflicting dates, “sales”, “best”, “delivery rate”, unspecified trend grain, missing N, multiple metrics or missing referents. Reject known unsupported requests, unsafe instructions and mixed intents. Unmatched language never executes.
3. Build exactly one internal plan, `{kind:"total",metric}`, `{kind:"series",metric,grain:day|week|month}` or `{kind:"categories",metric:gmv_brl|items_sold,n:1..100}`. Seal it with server-validated dates and expected version. No model call for an exact match, even if an interpreter is available. Deterministic mode clarifies an unfamiliar plausible paraphrase or rejects an unsupported question.
4. Only the server compiles a validated plan. Apply the [same guards](DP05A_SECURITY.md) to all modes. Verify before connecting, pin metadata and data to one snapshot, check coverage, execute bounded reads and validate every result. Release the connection before rendering. Return deterministic claims with evidence. Non-answer paths return no result claims.

### Future opt-in interpretation and confirmation

Outside `en-1`, “What did a typical basket cost?” could mean AOV or a median. A later assisted mode can propose delivered merchandise AOV, explicitly describing the mean, exclusions and denominator. Ask the user to confirm or revise. A median remains unsupported. Route known unsafe or unsupported requests directly to refusal. Never silently discard a conflicting date, metric, qualifier or ranking constraint. Use clarification when a required slot is missing or two meanings cannot be safely distinguished.

The adapter may propose only the three plan shapes above or `{kind:"abstain"}`. Decode one strict object. Reject duplicates, coercion, unknown keys, nonfinite numbers, Markdown and trailing content. No model-supplied dates, SQL, bindings, free-form filters, tools, URLs or answer text. Resolve catalog IDs and construct the proposal server-side. Abstention or contradiction with independently known slots yields clarification. An otherwise plausible interpretation lacking independent verification **always stops before database access**, regardless of confidence.

This requires a separately reviewed contract revision. Keep the frozen route stateless. Add a versioned assisted request with explicit opt-in, a disjoint `confirmation_required` response and a dedicated confirmation POST. The preview has no SQL, rows or claims. Return a short-lived opaque proposal ID, expiry, server-derived metric ID, definition, unit, exclusions, dates, shape, grain or explicit none, ranking dimension, direction, tie order and N or explicit none, dataset version, policy/catalog revisions and interpreter identity. Display every slot with equally accessible confirm, edit and cancel actions. Never infer consent from silence or a generic chat reply.

Bind an unpredictable single-use ID to the normalized plan, question digest, version, revisions, mode, originating short-lived browser session and a five-minute monotonic expiry in bounded local memory. No transcript storage. Introduce a separate unguessable session capability in a dedicated header with exact CORS rules in that revision. Origin alone cannot identify a user. Accept only the ID and explicit affirmative action from that session. Atomically consume before execution. Refuse missing, altered, expired, replayed or foreign confirmations. Edits invalidate the proposal and require a fresh preview. Revalidate the stored plan, limits and revisions, then check dataset identity inside the read-only transaction before business reads. No second inference. On drift require a fresh turn. No retry with a spent ID. Discard pending proposals on restart or cancellation.

### Adapter boundary

`propose(question, public_metric_dictionary, plan_schema, deadline) → untrusted bytes`. Host supplies identity from approved configuration, including immutable model revision, mode and adapter version. Use a single attempt, no tools, streaming to the UI, retrieval, model downloads, background retries or provider switching. Bind calls to cancellation. Never pass result rows, labels, SQL, conversation history, DSN, secrets, version hashes or logs. Treat delimiters and constrained decoding as usability aids only.

| Mode | Admission and failure |
| --- | --- |
| `deterministic` | Standalone default. `provider` reports grammar revision and `not_applicable`, no model fields and zero inference time. No adapter or model required. |
| `fixture` | Explicit test harness only. Replay frozen provider bytes or failures without network. Exercise a direct adapter test seam even on known questions. Only independently verified matching plans may execute in replay before the confirmation extension. Unknown cases fail closed. |
| `ollama` | Default inference adapter for the future assisted path only. Require approval, private endpoint, preinstalled digest-verified local model and denied runner egress. Disable cloud features and implicit pulls. Missing model or unverifiable isolation means unavailable. |
| `external_free` | Disabled and unreachable in the initial contract. A later change requires owner authorization of named vendor, model, quota, retention, payload and expiry, visible per-turn opt-in and preview of the exact outgoing question and public dictionary. No transfer without both approvals. Require enforceable zero billing and hard quota, deny overage, redirects and proxies. Otherwise remain disabled. |
| Paid | No adapter registration, credentials, billing path or fallback. A provider outage never implies transfer consent. |

## Semantic catalog `gold-1`

Plans can target two analytical views. The restricted login also reads six columns of the metadata view to verify the same snapshot without switching credentials. The model cannot select metadata. This approved scope preserves all three reporting view definitions and existing roles.

Source of truth is [Gold DDL](../infra/gold.sql), [publication](../warehouse/gold.py), [daily model](../warehouse/dbt/models/gold/daily_kpis.sql), [metrics](METRICS.md) and [current arithmetic](../backend/queries.py). Version and review the manifest with these sources. Reject drift. All projected values are expected non-null on stored rows. Verify this independently of view metadata.

| View and key | Complete projected column inventory by PostgreSQL type |
| --- | --- |
| `gold.v_dataset`, one active release, fixed metadata read only | text `dataset_version, source, currency`. timestamptz `published_at`. date `coverage_start, coverage_end, default_start, default_end`. Defaults describe the dashboard, excluded from Copilot grants. |
| `gold.v_daily_kpis`, one row per `purchase_date` including gaps | date `purchase_date`. bigint `orders_placed, delivered_orders, merchandise_orders, canceled_orders, delivery_time_orders, on_time_eligible_orders, on_time_orders, reviewed_orders, review_score_sum`. numeric `gmv_brl, freight_brl, delivery_seconds`. |
| `gold.v_daily_category_sales`, one row per `(purchase_date, category_code)` with delivered items | date `purchase_date`. text `category_code, category_label`. bigint `items_sold`. numeric `gmv_brl`. |

Version combines source, archive digest and publication revision. Data views have no version column. Snapshot isolation links both to the singleton. A KPI date has zero to many category rows. Joining by date repeats order measures. Category code is the identity, label is display text. Require one label per code over the interval. Keep `__unknown__` / Unknown and translation fallbacks. An order can span codes. Category GMV reconciles to KPI GMV before rounding across the full population only.

Use purchase cohorts in source wall time, no timezone conversion. Enforce `coverage_start ≤ start_date < end_date ≤ coverage_end` and 1–366 calendar days. Include start, exclude end. Weeks start Monday, months on day one. Clip both bucket edges. Retain zero-volume days. Clarify series over 100 buckets. Category rankings use only eligible codes, descending unrounded selected sum then ascending code in C collation. No offset or continuation. Empty ranking means no eligible categories.

| Allowed metric | Computation over selected days or bucket |
| --- | --- |
| `orders_placed`, `delivered_orders`, `merchandise_orders`, `canceled_orders` | Sum respectively all orders including unavailable, snapshot delivered even without items, delivered with items, canceled only. |
| `gmv_brl`, `freight_brl` | Sum delivered item prices and freight separately. GMV excludes payments and freight. |
| `aov_brl` | GMV / merchandise_orders. |
| `cancellation_rate_pct` | 100 × canceled_orders / orders_placed. |
| `avg_delivery_hours` | delivery_seconds / (3600 × delivery_time_orders). Eligible delivered orders have actual timestamp ≥ purchase. |
| `on_time_rate_pct` | 100 × on_time_orders / on_time_eligible_orders. Require delivery eligibility and estimated date ≥ purchase date. Actual date ≤ estimate is on time. |
| `avg_review_score` | review_score_sum / reviewed_orders. One selected valid answered score (1–5) per reviewed delivered order. |
| Category only `items_sold` and category `gmv_brl` | Sum delivered item rows or prices by code. No order metrics. |

Other columns are evidence components only. Sum first, use exact decimals, half-up once to two places. Empty additive components are zero. Zero denominator yields null with an explicit explanation. Never average averages, infer causality, or claim complete follow-up. Unsupported requests include net revenue, profit, refunds, payments, unavailable counts (absent from the view), repeat buyers, geography, identifiers, reviews as text, category AOV, arbitrary joins, predictions and live operational status. Frozen Lab results stay in their own GET routes.

## Answer and workspace

The [frozen design](DP05A.openapi.json) is a standalone OpenAPI 3.1 contract for implementation. Only after approval add its unique path and prefixed components to [the served file](../contracts/openapi.yaml). Preserve dataset, summary, timeseries, categories and both forecasting-lab GET operations, examples, errors, CORS and experiment artifacts. No writes or server conversation store.

- An answered turn binds the requested version, actual source, UTC publication time, coverage, selected interval, catalog, policy, template identity, approved view, parameterized SQL and ordered bindings. Expose only reviewed read templates with placeholders, never interpolated SQL or internal control commands. This narrow exception to the general SQL disclosure rule in [architecture](ARCHITECTURE.md) is limited to the approved Copilot route. Metadata and integrity checks are identified separately by fixed IDs.
- The result is a typed table. Column order and row width must match the [protocol](DP05A_EVALUATION.md). Compute each value and denominator from verified components. The renderer uses only the first returned row for a scoped statement, cites its zero-based row and value column, and labels a series observation as one bucket. For an empty ranking cite no row. State ties by reported order without implying a unique winner. Never infer totals from a subset. No second generative pass. Validate final text by exact reconstruction and validate the entire envelope before releasing bytes.
- Display a compact question history in memory, selected dates with exclusive end, historical/follow-up warning, source and synthetic badge, model/mode and last outcome. Show configured mode before submit and actual execution path afterward. Mark model availability unknown until a response. Label fixture replay independently from dataset source. A deterministic answer can use synthetic data. A fixture identifies simulated inference only. Changes to source/version invalidate old context. On 409 refresh metadata and require explicit resubmission. Never silently rerun. Disable duplicate sends and support cancellation.
- Put metric definition, denominator, unit, coverage and truncation beside the answer. Expand evidence for copyable read-only SQL, typed parameters, view, template, release, timing and request ID. No SQL editor or execute button. Use accessible tables with headers and keyboard controls, horizontal scroll on small screens, live status and visible focus. Use plain text for all values. Format BRL and percentages once, distinguish null from zero.
- Offer line charts for series with gaps at nulls, zero-based bars for rankings, a value card for totals and a table fallback throughout. Bind only declared axes, show bucket bounds and units, no smoothing, extrapolation or hidden categories. For an empty ranking or entirely null series use `none`, retain the table and explain absent eligibility. Keep a zero-valued series visible. A clarification offers editable rewrites, a refusal gives a short safe scope explanation. On failure clear pending evidence and surface a retry action where appropriate. Never treat prior results as the new answer.

## Subsequent scope

Stage multiple metrics with compatible grains and independent denominators, explicit pairs of matched periods with zero-base comparison rules, and controlled follow-ups referencing a validated prior plan and pinned version. Reconfirm changed scope. Extend evidence inspection with per-claim cell lineage and comparison components. Add accessible comparison and multi-series charts with compatible units. Each extension needs versioned schemas, reviewed templates, budget tests and fresh evaluation cases. Explicitly authorized free providers remain an optional later integration under the transfer controls above. No automatic fallback or paid path.
