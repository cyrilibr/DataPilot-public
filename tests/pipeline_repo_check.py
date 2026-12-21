"""Static DP-06D Phase 1a checks. Stdlib only, no database: run with `python -m unittest -q tests/pipeline_repo_check.py`.

They catch drift in the SQL text, the documentation and the CI wiring; they prove nothing about database behaviour (that is
tests/test_pipeline_postgres.py and tests/pipeline_boundary.sql, which need a real PostgreSQL)."""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def text(path):
    return (ROOT / path).read_text(encoding="utf-8")


def sql_without_comments():
    return "\n".join(line.split("--", 1)[0] for line in text("infra/pipeline.sql").splitlines())


class PipelineSql(unittest.TestCase):
    def test_every_function_pins_its_search_path(self):
        body = sql_without_comments()
        headers = re.findall(r"CREATE OR REPLACE FUNCTION pipeline\.\w+.*?AS \$\$", body, re.S)
        self.assertEqual(7, len(headers))
        for header in headers:
            self.assertIn("SET search_path = pg_catalog, pg_temp", header, header)
        definers = [h for h in headers if "SECURITY DEFINER" in h]
        self.assertEqual(5, len(definers))

    def test_no_public_grants_or_disabled_triggers(self):
        body = sql_without_comments()
        for forbidden in (r"GRANT\s+ALL", r"\bTO\s+PUBLIC\b", r"DISABLE\s+TRIGGER", r"SESSION_REPLICATION_ROLE",
                          r"ALTER\s+TABLE\s+published\."):
            self.assertIsNone(re.search(forbidden, body, re.I), forbidden)

    def test_dollar_quotes_are_balanced_and_the_fence_is_a_deferred_constraint_trigger(self):
        body = text("infra/pipeline.sql")
        self.assertEqual(0, body.count("$$") % 2)
        self.assertRegex(body, r"CREATE CONSTRAINT TRIGGER pipeline_publication_fence\s+AFTER INSERT ON published\.dataset\s+"
                               r"DEFERRABLE INITIALLY DEFERRED")
        self.assertNotIn("CREATE OR REPLACE CONSTRAINT TRIGGER", body)  # unsupported by PostgreSQL

    def test_every_error_code_is_documented_and_exercised(self):
        codes = set(re.findall(r"ZP[LF]\d\d", text("infra/pipeline.sql")))
        self.assertEqual(32, len(codes))
        docs = text("docs/DP06D.md")
        tests = text("tests/test_pipeline_postgres.py") + text("tests/pipeline_boundary.sql")
        for code in sorted(codes):
            self.assertIn(code, docs, f"{code} undocumented")
            self.assertIn(code, tests, f"{code} untested")


class Wiring(unittest.TestCase):
    def test_password_validation_checks_all_existing_credentials(self):
        body = sql_without_comments()
        names = ("POSTGRES_PASSWORD", "LOADER_PASSWORD", "DBT_PASSWORD", "API_PASSWORD")
        variables = [f":'{name.lower()}'" for name in names]
        for name in names:
            self.assertIn(f"\\getenv {name.lower()} {name}", body)
        self.assertIn(f":'pipeline_password' NOT IN ({', '.join(variables)})", body)
        self.assertIn(f"for name in {' '.join(names)}; do", text(".github/workflows/bronze.yml"))

    def test_compose_and_dockerfile_stay_unchanged_in_kind(self):
        self.assertNotIn("PIPELINE", text("compose.yaml"))  # the DP-06C self-check pins four password variables

    def test_env_example_has_only_a_placeholder(self):
        self.assertRegex(text(".env.example"), r"(?m)^PIPELINE_PASSWORD=replace-with-pipeline-password\s*$")

    def test_workflow_applies_the_ledger_after_quality_and_runs_the_suites(self):
        workflow = text(".github/workflows/bronze.yml")
        self.assertLess(workflow.index("infra/quality.sql"), workflow.index("infra/pipeline.sql"))
        self.assertLess(workflow.index("infra/pipeline.sql"), workflow.index("python -m pytest"))
        self.assertLess(workflow.index("infra/copilot_role.sql"), workflow.index("tests/pipeline_boundary.sql"))
        self.assertRegex(workflow, r"for name in [A-Z_ ]*API_PASSWORD PIPELINE_PASSWORD; do")
        self.assertIn("test_pipeline", workflow)
        self.assertIn("tests/pipeline_repo_check.py", workflow)

    def test_the_image_ships_the_orchestrator_files_and_the_sql_its_tests_read(self):
        dockerfile = text("infra/warehouse.Dockerfile")
        self.assertRegex(dockerfile, r"COPY warehouse/pipeline\.py warehouse/pipeline_stage\.py \./warehouse/")
        self.assertIn("COPY tests/*.py ./tests/", dockerfile)
        self.assertIn("!tests/*.py", text(".dockerignore"))
        # tests/test_pipeline.py compares the error vocabulary with the SQL; the checks image has no bind mount of the repository.
        self.assertRegex(dockerfile, r"COPY [^\n]*infra/pipeline\.sql[^\n]* \./infra/")

    def test_ledger_tests_never_skip_silently(self):
        for path in ("tests/test_pipeline_postgres.py", "tests/test_pipeline_orchestrator_postgres.py"):
            source = text(path)
            self.assertNotIn("pytest.skip", source)
            self.assertNotIn("importorskip", source)
        workflow = text(".github/workflows/bronze.yml")
        self.assertIn("shell: bash", workflow)
        self.assertRegex(workflow, r'SKIPPED\.\*[^\n]*test_pipeline[^\n]*\n[^\n]*\n\s*exit 1')

    def test_docs_state_that_nothing_was_executed_against_postgres(self):
        self.assertIn("PENDING CI", text("docs/DP06D.md"))


if __name__ == "__main__":
    unittest.main()
