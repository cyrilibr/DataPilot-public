# DataPilot API v1

[OpenAPI 3.1 contract](../contracts/openapi.yaml) defines paths, operation IDs, parameters, models and synthetic response examples. Use it as the source for TypeScript types and frontend fixtures. FastAPI must pass contract tests against it. [Metrics](METRICS.md) defines the numeric semantics.

| GET route | Query | Frontend use |
| --- | --- | --- |
| `/api/v1/dataset` | None | Load snapshot version, source, UTC publication timestamp, BRL currency, observed coverage and initial range. |
| `/api/v1/summary` | `start_date`, `end_date` | KPI cards with eligibility counts. |
| `/api/v1/timeseries` | Same dates plus `grain=day\|week\|month`, default `day` | Chronological buckets with the same KPIs. |
| `/api/v1/categories` | Same dates plus `page` (1–10,000, default 1) and `page_size` (1–100, default 20) | Delivered merchandise category ranking. |

## Request and response behavior

- Configure API base URL independently from the frontend. The local default is `http://localhost:8000`. Use GET with JSON responses. Responses carry a server-generated `X-Request-ID`, exposed by CORS, and `Cache-Control: no-store`. The MVP has loopback-only browser access as specified in the [architecture](ARCHITECTURE.md).
- Send strict `YYYY-MM-DD` date strings as calendar dates. Both dates are required on analytics routes. Require `coverage.start_date ≤ start_date < end_date ≤ coverage.end_date` and at most 366 days. Coverage starts on the earliest purchase date and ends on the day after the latest purchase date. Default to the last 90 calendar days in coverage, or the full coverage if shorter. Date pickers with inclusive end dates must add one calendar day before sending the request.
- All successful analytics responses echo `dataset_version`, `start_date` and `end_date`. Start with dataset metadata, then fetch the three analytics views in parallel using the same dates. If response versions differ, refresh metadata and restart the queries from page 1. This also applies if a refresh makes a previously valid range unavailable. Show a historical coverage notice, including possible incomplete edge periods and follow-up. Label all responses with source `synthetic` as demo data.
- Series includes every intersecting calendar bucket, including empty ones, sorted by start date. Weeks begin Monday and months on day one. Each bucket reports the portion inside the request, with inclusive start and exclusive end. Empty periods have zero counts and sums, and null averages and rates.
- Categories includes those with eligible items in the range, including the reserved unknown category when present. Sort numerically by GMV descending, then by `category_code` in ascending byte order. `total_items` is the count of distinct category rows before pagination. Use `page * page_size < total_items` to enable Next. A valid page beyond the result set returns HTTP 200 with an empty `items` array. Reset the page when the date range or page size changes.
- Numeric counts are JSON integers. Money, percentages, averages and review scores use two-place decimal strings. Render null as unavailable, preserve zeros and display percentages directly. Keep date strings out of browser timezone conversions.

## Errors and integration tests

All listed errors are JSON `{ "error": { "code": "...", "message": "...", "request_id": "..." } }`. The body request ID matches the response header. The client branches on HTTP status and code. Use readable messages for users and include the request ID for support.

| HTTP | Code | Behavior |
| --- | --- | --- |
| 422 | `VALIDATION_ERROR` | Missing, malformed, duplicate or unknown query parameter, or disallowed date range. FastAPI maps request-validation errors into this envelope. |
| 500 | `INTERNAL_ERROR` | Unexpected server failure. Return a generic message and log the cause internally. |
| 503 | `DATA_UNAVAILABLE` | No published snapshot, database unavailable, or query deadline exceeded. Show an unavailable state and allow retry. |

Frontend fixtures should cover the success examples, a zero-volume window, partial buckets, category rank ties, an empty page, and the error envelope. Backend tests verify required types, path/parameter parity, half-open date edges, zero/null semantics, ratio recomputation, sorting, limits, timeout behavior and query rejection. Coordinate contract changes in the issue with the owner and frontend agent. Breaking changes require a new versioned path.
