\set ON_ERROR_STOP on
-- Only the new synthetic cluster loads this file. No reload of an existing postmaster.
\! cd "$PGDATA" && sed 's/@CLIENT@/172.30.252.3/g' /copilot_hba.conf > candidate.rules && cat pg_hba.conf >> candidate.rules && mv candidate.rules pg_hba.conf
\if :SHELL_ERROR
\quit 1
\endif
INSERT INTO bronze.batches(archive_sha256) VALUES (repeat('1',64));
INSERT INTO published.dataset(batch_id,dataset_version,source,coverage_start,coverage_end)
VALUES (1,'synthetic-lab-1','synthetic',date '2020-01-05',date '2020-01-06' + 110*7 + 3);
INSERT INTO published.daily_kpis
SELECT coverage_start + i, 0,0,0,0,0,0,0,0,0,0,0,0,0
FROM published.dataset, LATERAL generate_series(0,coverage_end-coverage_start-1) i;
