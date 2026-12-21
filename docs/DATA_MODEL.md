# Olist data model

Inspected the nine CSV entries directly in the local `Downloads/archive.zip`, without extracting data. The orders CSV contains 99,441 records with purchase timestamps from `2016-09-04 21:15:19` through `2018-10-17 17:30:18`. Counts describe the input snapshot. Olist and collaborators publish it under CC BY-NC-SA 4.0. Attribute the authors and source, record changes when sharing adapted data and review redistribution and noncommercial terms before publishing data-derived artifacts. Keep raw and derived bulk data local. [Olist dataset card](https://www.kaggle.com/datasets/olistbr/brazilian-ecommerce)

## Verified CSV headers

| File | Columns in source order |
| --- | --- |
| `olist_customers_dataset.csv` | `customer_id,customer_unique_id,customer_zip_code_prefix,customer_city,customer_state` |
| `olist_geolocation_dataset.csv` | `geolocation_zip_code_prefix,geolocation_lat,geolocation_lng,geolocation_city,geolocation_state` |
| `olist_order_items_dataset.csv` | `order_id,order_item_id,product_id,seller_id,shipping_limit_date,price,freight_value` |
| `olist_order_payments_dataset.csv` | `order_id,payment_sequential,payment_type,payment_installments,payment_value` |
| `olist_order_reviews_dataset.csv` | `review_id,order_id,review_score,review_comment_title,review_comment_message,review_creation_date,review_answer_timestamp` |
| `olist_orders_dataset.csv` | `order_id,customer_id,order_status,order_purchase_timestamp,order_approved_at,order_delivered_carrier_date,order_delivered_customer_date,order_estimated_delivery_date` |
| `olist_products_dataset.csv` | `product_id,product_category_name,product_name_lenght,product_description_lenght,product_photos_qty,product_weight_g,product_length_cm,product_height_cm,product_width_cm` |
| `olist_sellers_dataset.csv` | `seller_id,seller_zip_code_prefix,seller_city,seller_state` |
| `product_category_name_translation.csv` | `product_category_name,product_category_name_english` |

## Bronze and Silver

Bronze has one row per CSV data record, keyed by snapshot, file and logical record number. Parse CSV quoting and embedded newlines, preserve values as text, and retain every parsed record. Reject malformed files or header drift. Silver casts source money to exact two-decimal numeric, preserves ZIP prefixes as padded five-character text, renames the two source `lenght` columns, and validates data types and keys. Treat source timestamps as timezone-naive local wall time. Use their calendar dates for reporting and their wall-clock differences for durations.

Silver orders, customers, sellers and products retain one row per source entity ID. Keep the eight observed order statuses: `approved`, `canceled`, `created`, `delivered`, `invoiced`, `processing`, `shipped` and `unavailable`. Items use `(order_id, order_item_id)` and payments use `(order_id, payment_sequential)`. Retain review candidates at Bronze record grain after typing. Choose a single valid, answered review per order by descending answer timestamp, then descending creation timestamp with nulls last, then ascending source record number. Record counts of invalid and unselected reviews. Category translation is keyed by Portuguese category. Preserve geolocation at source record grain for later work. ZIP prefixes are nonunique and excluded from v1 joins.

## Gold

| Model | Grain and key | Measures or relationships |
| --- | --- | --- |
| `dim_date` | One calendar date, primary key `date` | Day, ISO week start (Monday), month start. Populate every date in observed purchase coverage. |
| `dim_customer` | One order-facing `customer_id` | Buyer state and internal `customer_unique_id` for distinct buyer analyses. Historical attributes come from the order-facing record. |
| `dim_product` | One `product_id` | Original category code and English display label. Use Portuguese as fallback when translation is absent. Reserve code `__unknown__` and label `Unknown` for missing category. |
| `dim_seller` | One `seller_id` | Seller state. |
| `fct_orders` | One `order_id` | Buyer and purchase date foreign keys, snapshot status, lifecycle timestamps, rollups for item price, freight and payment totals, evidence counts and selected review score. |
| `fct_order_items` | One `(order_id, order_item_id)` | Product and seller foreign keys, line price, freight and shipping limit. One row represents one item. |
| `fct_order_payments` | One `(order_id, payment_sequential)` | Payment value, method and installments. Installments describe the source line and do not multiply its value. |

Aggregate items and payments independently to order grain and left join both rollups and the selected review to orders. Keep absent item and payment evidence distinguishable from a recorded zero. Product and seller reporting starts at item grain with only many-to-one joins. Keep order payment and delivery measures out of item aggregates. Use Gold reporting views `gold.v_dataset` (one published snapshot), `gold.v_daily_kpis` (one purchase date with additive sums and denominators) and `gold.v_daily_category_sales` (one purchase date and category). Expose only required reporting columns. Summary and series aggregate the same daily view and recompute ratios from their components.

## Quality gates

- Match loaded Bronze row counts to parsed records. Reconcile Silver retained and excluded records to Bronze, including reasons. Fail publication on missing keys, duplicate dimension/item/payment keys, unexpected status, orphan core foreign keys or invalid required dates and item/payment money. Use dbt uniqueness, not-null, accepted-values, relationship and custom reconciliation tests.
- Validate score in 1–5, nonnegative money and chronological delivery pairs. Count missing or invalid optional lifecycle and review values and exclude them from affected denominators. Do not silently drop orders due to incomplete child records. Flag delivered orders without item rows and compare payment totals with item plus freight totals for orders with both, recording signed deltas and missing-payment counts. Preserved mismatches are diagnostic.
- Verify Gold order count equals Silver order count. Reconcile item and payment sums at order grain independently. Reconcile delivered category GMV to daily GMV before rounding. Use a fixture with two items, split payments, multiple reviews, missing child records and a canceled order to detect fan-out and eligibility regressions.
