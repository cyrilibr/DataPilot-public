\set ON_ERROR_STOP on
-- Disposable cluster only. The main postmaster reads these rules on its first start.
\! cd "$PGDATA" && sed 's/@CLIENT@/172.30.251.3/g' /copilot_hba.conf > copilot.rules && cat pg_hba.conf >> copilot.rules && mv copilot.rules pg_hba.conf
\if :SHELL_ERROR
\quit 1
\endif
