"""Static DP-06D Phase 3 checks. Stdlib only, no database: run with `python -m unittest -q tests/pipeline_monitor_repo_check.py`.

They pin the installation wiring (image, CI order, atomicity and rollback steps), the read-only shape of the reader and the
tests' never-skip rule. They prove nothing about database behaviour: that is tests/test_pipeline_monitor_postgres.py and
tests/pipeline_monitor_boundary.sql, which need a real PostgreSQL."""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def text(path):
    return (ROOT / path).read_text(encoding="utf-8")


class Installation(unittest.TestCase):
    def test_the_checks_image_and_the_build_context_carry_both_sql_files(self):
        dockerfile, ignore = text("infra/warehouse.Dockerfile"), text(".dockerignore")
        checks = dockerfile.split("FROM silver AS checks")[1].split("FROM checks AS catalog-snapshot")[0]
        for name in ("pipeline_monitor.sql", "pipeline_monitor_rollback.sql"):
            self.assertIn(f"infra/{name}", checks, name)
            self.assertIn(f"!infra/{name}", ignore.splitlines(), name)
        self.assertIn("infra/pipeline.sql", checks)  # Phase 1a's line is unchanged in kind

    def test_checks_ships_the_acceptance_helper_imports(self):
        dockerfile = text("infra/warehouse.Dockerfile")
        context = text(".dockerignore").splitlines()
        checks = dockerfile.split("FROM silver AS checks")[1].split("FROM checks AS catalog-snapshot")[0]
        copies = {source for line in checks.splitlines() if line.startswith("COPY ") and line.endswith(" ./infra/")
                  for source in line.split()[1:-1]}
        for module in ("dp06d_monitor_acceptance", "dp06d_acceptance", "dp06c_acceptance"):
            path = f"infra/{module}.py"
            self.assertIn(f"!{path}", context)
            self.assertIn(path, copies)
            self.assertEqual(dockerfile.count(path), 1)

    def test_ci_installs_after_the_ledger_proves_atomicity_and_repeatability_before_the_suite(self):
        workflow = text(".github/workflows/bronze.yml")
        install = workflow.index("dbsql < infra/pipeline_monitor.sql")
        self.assertLess(workflow.index("-v ON_ERROR_STOP=1 < infra/pipeline.sql"), install)
        self.assertLess(install, workflow.index("python -m pytest"))
        self.assertIn("pipeline_monitor_broken.sql", workflow)
        self.assertIn("DP-06D monitoring atomicity probe reached", workflow)
        self.assertEqual(2, workflow.count('reject_monitor_probe < "$RUNNER_TEMP/pipeline_monitor_broken.sql"'))
        self.assertIn("monitor_failure commit", workflow)
        self.assertIn('test "$committed" != "$installed"', workflow)
        self.assertGreaterEqual(workflow.count("dbsql < infra/pipeline_monitor.sql"), 3)  # first, repeat, reinstall after rollback
        self.assertLess(workflow.index("infra/copilot_role.sql"), workflow.index("tests/pipeline_monitor_boundary.sql"))
        self.assertLess(workflow.index("tests/pipeline_monitor_boundary.sql"), workflow.index("infra/pipeline_monitor_rollback.sql"))
        self.assertIn("tests/pipeline_monitor_repo_check.py", workflow)

    def test_the_rollback_proof_covers_ledger_fence_publications_and_both_full_rollback_orders(self):
        workflow = text(".github/workflows/bronze.yml")
        for needle in ("pipeline.runs t", "pipeline.stage_attempts t", "pipeline.publications t", "published.dataset t", "pg_trigger",
                       "DROP SCHEMA pipeline CASCADE", "monitoring-first rollback", "CASCADE was expected to remove"):
            self.assertIn(needle, workflow, needle)
        self.assertNotRegex(workflow, r"test .*&& test")

    def test_postgres_tests_are_covered_by_the_ci_skip_rule_and_never_skip(self):
        self.assertTrue((ROOT / "tests/test_pipeline_monitor_postgres.py").exists())
        self.assertRegex(text(".github/workflows/bronze.yml"), r'SKIPPED\.\*\([^)]*test_pipeline[^)]*\)')
        for path in ("tests/test_pipeline_monitor_postgres.py", "tests/test_pipeline_monitor.py"):
            self.assertNotRegex(text(path), r"pytest\.skip|importorskip|skipif|xfail")

    def test_phase_1a_files_do_not_know_about_the_monitor(self):
        for path in ("infra/pipeline.sql", "tests/pipeline_boundary.sql", "tests/copilot_quality_boundary.sql", "warehouse/pipeline.py"):
            self.assertNotIn("pipeline_monitor", text(path), path)
            self.assertNotIn("v_pipeline_", text(path), path)


class ReaderIsReadOnlyAndNarrow(unittest.TestCase):
    source = text("backend/pipeline_monitor.py")
    code = "\n".join(line.split("#", 1)[0] for line in source.splitlines())

    def test_it_issues_no_write_and_names_only_the_three_views(self):
        for verb in ("INSERT", "UPDATE", "DELETE", "TRUNCATE", "CREATE", "ALTER", "DROP", "GRANT", "CALL"):
            self.assertIsNone(re.search(rf"[\"' ]{verb} ", self.code), verb)
        self.assertEqual({"gold.v_pipeline_status", "gold.v_pipeline_runs", "gold.v_pipeline_attempts"},
                         set(re.findall(r"gold\.v_pipeline_\w+", self.code)))
        self.assertNotRegex(self.code, r"(?<![\w.])pipeline\.(runs|stage_attempts|publications|supervised)")
        self.assertIn("REPEATABLE READ, READ ONLY", self.code)
        self.assertIn("statement_timeout = '2s'", self.code)

    def test_it_never_logs_error_text_and_never_touches_the_error_counter(self):
        self.assertIsNone(re.search(r"(?<![\w`])(metrics|observability)\.\w*error|count_database|database_errors\.", self.code))
        for call in re.findall(r"logger\.\w+\(.*\)", self.code):
            self.assertRegex(call, r"type\(exc\)\.__name__")
            self.assertNotRegex(call, r"exc_info|str\(|repr\(")

    def test_it_imports_no_execution_or_warehouse_machinery(self):
        for module in ("subprocess", "warehouse", "socket", "requests", "httpx", "urllib"):
            self.assertNotRegex(self.code, rf"^\s*(import|from) {module}\b", module)

    def test_the_existing_dp06c_modules_only_gained_the_documented_hooks(self):
        observability = text("backend/observability.py")
        self.assertIn("from backend import pipeline_monitor", observability)
        self.assertEqual(1, observability.count("pipeline_monitor.observe()"))
        self.assertNotIn("pipeline_monitor", text("backend/api.py"))
        self.assertNotIn("pipeline_monitor", text("backend/main.py"))


class Documentation(unittest.TestCase):
    def test_the_contract_document_states_the_window_and_the_unverified_parts(self):
        doc = text("docs/DP06D_MONITORING.md")
        for needle in ("recent window", "never a lifetime", "PENDING CI", "awaiting_recovery", "outside_window",
                       "pipeline_monitor_rollback.sql"):
            self.assertIn(needle, doc, needle)


if __name__ == "__main__":
    unittest.main()
