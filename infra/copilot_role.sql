CREATE ROLE datapilot_copilot NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
  NOINHERIT NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 2;
GRANT CONNECT ON DATABASE datapilot TO datapilot_copilot;
GRANT USAGE ON SCHEMA gold TO datapilot_copilot;
GRANT SELECT (dataset_version, source, published_at, currency, coverage_start, coverage_end)
  ON gold.v_dataset TO datapilot_copilot;
GRANT SELECT (purchase_date, orders_placed, delivered_orders, merchandise_orders,
  gmv_brl, freight_brl, canceled_orders, delivery_time_orders, delivery_seconds,
  on_time_eligible_orders, on_time_orders, reviewed_orders, review_score_sum)
  ON gold.v_daily_kpis TO datapilot_copilot;
GRANT SELECT (purchase_date, category_code, category_label, items_sold, gmv_brl)
  ON gold.v_daily_category_sales TO datapilot_copilot;
ALTER ROLE datapilot_copilot IN DATABASE datapilot SET search_path = pg_catalog, pg_temp;
ALTER ROLE datapilot_copilot IN DATABASE datapilot SET default_transaction_read_only = on;
ALTER ROLE datapilot_copilot IN DATABASE datapilot SET statement_timeout = '2s';
ALTER ROLE datapilot_copilot IN DATABASE datapilot SET lock_timeout = '250ms';
ALTER ROLE datapilot_copilot IN DATABASE datapilot SET idle_in_transaction_session_timeout = '3s';
ALTER ROLE datapilot_copilot IN DATABASE datapilot SET work_mem = '4MB';
ALTER ROLE datapilot_copilot IN DATABASE datapilot SET temp_file_limit = '16MB';
ALTER ROLE datapilot_copilot IN DATABASE datapilot SET max_parallel_workers_per_gather = 0;
