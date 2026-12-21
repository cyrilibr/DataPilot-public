# Business metrics

All v1 KPIs group by the purchase date on the source record. Use half-open date intervals `[start_date, end_date)`. The source has no timezone offsets. Treat its timestamps as Brazilian local wall time without applying UTC conversions. Show these figures as historical purchase cohorts based on snapshot status. The observed bounds do not certify complete first or last periods or full delivery/review follow-up. Late cohorts can have fewer finalized orders. Historical delivery, review and GMV figures use retrospective information.

| API field / dashboard label | Eligibility and formula |
| --- | --- |
| `orders_placed` / Orders placed | Count all distinct purchase orders in the cohort, including those later canceled or unavailable. |
| `delivered_orders` / Delivered orders | Count cohort orders with snapshot status `delivered`, regardless of missing delivery timestamps or items. |
| `merchandise_orders` / Delivered orders with items | Count delivered orders with at least one valid item. This is the denominator for AOV. |
| `gmv_brl` / Delivered merchandise GMV | Sum line `price` for delivered orders. Exclude freight and payments. Treat this as observed merchandise value in BRL. Costs, taxes, commissions, returns/refunds and seller payouts are unavailable, so revenue and profit cannot be calculated from it. |
| `freight_brl` / Delivered freight | Sum `freight_value` over the same delivered items. |
| `aov_brl` / Average delivered merchandise value | `gmv_brl / merchandise_orders`. |
| `canceled_orders` / Canceled orders | Count only status `canceled`. |
| `cancellation_rate_pct` / Cancellation rate | `100 × canceled_orders / orders_placed`. `unavailable` is tracked separately. |
| `delivery_time_orders` and `avg_delivery_hours` / Average delivery time | Delivered orders with actual customer timestamp on or after purchase. Sum elapsed wall-clock seconds and divide by eligible order count and 3600. |
| `on_time_eligible_orders`, `on_time_orders` and `on_time_rate_pct` / On-time delivery | Of the delivery-time cohort, require an estimated date on or after purchase date. Count eligible actual delivery dates on or before estimated dates. Divide on-time count by eligible count and multiply by 100. Compare calendar dates to avoid interpreting a date stored at midnight as a midnight deadline. |
| `reviewed_orders` and `avg_review_score` / Average review score | Delivered cohort orders with a selected valid answered review. Average one 1–5 score per reviewed order. |
| Category `items_sold` and `gmv_brl` / Delivered items and GMV | Count delivered item rows and sum their prices. Include the unknown category. An order may span multiple categories. |

Return zero for empty counts and sums. Return null for ratios and averages with no eligible denominator. Round only final decimal results to two digits using half-up rounding. Compute summary and bucket ratios from sums and eligible counts. Never average rates or per-period averages. Display denominators beside rates and averages where useful. Format monetary values as BRL and percentages as percentage points already on a 0–100 scale.

Payment totals are warehouse diagnostics. Payments can span methods and amounts can differ from merchandise plus freight. Repeat buyer metrics are deferred until the period and buyer eligibility are defined using `customer_unique_id`. Distinct buyers are nonadditive across dates and categories.

## Reconciliation example

One delivered order has two items at BRL 30.00 and 70.00 with BRL 10.00 total freight and two payment lines totaling BRL 110.00. A second order is canceled. The cohort has two placed orders, one delivered and one canceled. GMV is BRL 100.00, AOV is BRL 100.00 and the cancellation rate is 50.00%. Summing category GMV yields BRL 100.00. Multiple reviews for the delivered order contribute at most one score.
