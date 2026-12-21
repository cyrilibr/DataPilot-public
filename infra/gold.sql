\set ON_ERROR_STOP on
BEGIN;
CREATE SCHEMA IF NOT EXISTS candidate AUTHORIZATION datapilot_dbt;
CREATE SCHEMA IF NOT EXISTS published AUTHORIZATION datapilot_dbt;
CREATE SCHEMA IF NOT EXISTS gold;
GRANT USAGE ON SCHEMA gold TO datapilot_api, datapilot_dbt;

CREATE TABLE IF NOT EXISTS published.dataset (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    batch_id bigint NOT NULL REFERENCES bronze.batches,
    dataset_version text UNIQUE NOT NULL,
    source text NOT NULL CHECK (source IN ('olist','synthetic')),
    published_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    coverage_start date NOT NULL,
    coverage_end date NOT NULL CHECK (coverage_end > coverage_start)
);
CREATE TABLE IF NOT EXISTS published.daily_kpis (
    purchase_date date PRIMARY KEY,
    orders_placed bigint NOT NULL, delivered_orders bigint NOT NULL, merchandise_orders bigint NOT NULL,
    gmv_brl numeric NOT NULL, freight_brl numeric NOT NULL,
    canceled_orders bigint NOT NULL, unavailable_orders bigint NOT NULL,
    delivery_time_orders bigint NOT NULL, delivery_seconds numeric NOT NULL,
    on_time_eligible_orders bigint NOT NULL, on_time_orders bigint NOT NULL,
    reviewed_orders bigint NOT NULL, review_score_sum bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS published.daily_category_sales (
    purchase_date date NOT NULL, category_code text NOT NULL, category_label text NOT NULL,
    items_sold bigint NOT NULL, gmv_brl numeric NOT NULL,
    PRIMARY KEY (purchase_date, category_code)
);
GRANT SELECT, INSERT, DELETE ON published.dataset, published.daily_kpis,
    published.daily_category_sales TO datapilot_dbt;

CREATE OR REPLACE VIEW gold.v_dataset AS
select dataset_version, source, published_at, 'BRL'::text as currency, coverage_start, coverage_end,
    greatest(coverage_start, coverage_end - 90) as default_start, coverage_end as default_end
from published.dataset;
CREATE OR REPLACE VIEW gold.v_daily_kpis AS
select purchase_date, orders_placed, delivered_orders, merchandise_orders, gmv_brl, freight_brl,
    canceled_orders, delivery_time_orders, delivery_seconds, on_time_eligible_orders,
    on_time_orders, reviewed_orders, review_score_sum
from published.daily_kpis;
CREATE OR REPLACE VIEW gold.v_daily_category_sales AS
select purchase_date, category_code, category_label, items_sold, gmv_brl
from published.daily_category_sales;
GRANT SELECT ON gold.v_dataset, gold.v_daily_kpis, gold.v_daily_category_sales TO datapilot_api;
COMMIT;
