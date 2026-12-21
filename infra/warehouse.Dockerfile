ARG RUNTIME_IMAGE=api-base
ARG SCHEMA_IMAGE=silver

FROM python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016 AS bronze

WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
COPY pyproject.toml requirements-test.txt ./
COPY warehouse/__init__.py warehouse/olist.py warehouse/ingest.py ./warehouse/
RUN python -m pip install --no-cache-dir . -r requirements-test.txt
USER 65534:65534

FROM bronze AS silver
USER root
COPY requirements-dbt.txt ./
RUN pip install --no-cache-dir -q -r requirements-dbt.txt && pip check
ENV HOME=/tmp DBT_SEND_ANONYMOUS_USAGE_STATS=false DBT_PROFILES_DIR=/app/warehouse/dbt \
    DBT_PROJECT_DIR=/app/warehouse/dbt DBT_TARGET_PATH=/tmp/target DBT_LOG_PATH=/tmp/logs
COPY warehouse/dbt/ ./warehouse/dbt/
COPY warehouse/silver.py warehouse/gold.py warehouse/gold_validation.py warehouse/quality_inventory.json ./warehouse/
# DP-06D Phase 1b: the orchestrator and its stage runner (they import only the files above, ingest and olist).
COPY warehouse/pipeline.py warehouse/pipeline_stage.py ./warehouse/
# DP-06B-I: the publisher validates and retains quality evidence (pydantic is already pinned by requirements-dbt.txt).
COPY backend/__init__.py backend/catalog.py backend/quality.py backend/quality_collect.py ./backend/
COPY infra/gold.sql ./warehouse/
COPY tests/*.py ./tests/
USER 65534:65534

FROM silver AS checks
USER root
COPY backend/requirements.txt ./backend/
RUN pip install --no-cache-dir -q -r backend/requirements.txt httpx==0.28.1 httpcore==1.0.9 && pip check
COPY backend/*.py ./backend/
COPY contracts/openapi.yaml contracts/forecasting-lab-artifact.schema.json ./contracts/
COPY docs/DP05A.openapi.json docs/METRICS.md ./docs/
COPY infra/bronze.sql infra/gold.sql infra/quality.sql infra/pipeline.sql infra/pipeline_monitor.sql infra/pipeline_monitor_rollback.sql infra/copilot_role.sql infra/copilot_operator.py ./infra/
COPY infra/dp06d_monitor_acceptance.py infra/dp06d_acceptance.py infra/dp06c_acceptance.py ./infra/
COPY infra/dp06c_contract_probe.py infra/compose.operations.yaml ./infra/
COPY compose.yaml ./
COPY lab/protocol.json lab/v2_provenance.json ./lab/
COPY lab/publish_artifact.py ./lab/
USER 65534:65534

# DP-06A: deterministic catalog snapshot. `dbt parse` is offline and needs no database or credentials (the values
# below are inert placeholders); the generator fails if its extracted dependencies differ from the manifest.
FROM checks AS catalog-snapshot
USER root
RUN mkdir /catalog /tmp/manifest && chown 65534:65534 /catalog /tmp/manifest
USER 65534:65534
RUN PGHOST=unused PGDATABASE=unused DBT_ENV_SECRET_PASSWORD=unused DP_SCHEMA=candidate \
    dbt parse --vars 'batch_id: 1' --no-partial-parse --target-path /tmp/manifest \
    && python -m backend.catalog_build --manifest /tmp/manifest/manifest.json --out /catalog/catalog.snapshot.json \
    && python -m backend.quality_collect --manifest /tmp/manifest/manifest.json --catalog /catalog/catalog.snapshot.json \
       --out /catalog/quality.inventory.json

FROM scratch AS catalog-artifact
COPY --from=catalog-snapshot /catalog/catalog.snapshot.json /catalog/quality.inventory.json /

FROM python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016 AS api-base
WORKDIR /app
COPY backend/requirements.txt ./backend/
RUN pip install --no-cache-dir -q -r backend/requirements.txt && pip check
USER 65534:65534

# Allow an offline rebuild using the same pinned packages from existing local images.
FROM ${RUNTIME_IMAGE} AS runtime-deps
FROM ${SCHEMA_IMAGE} AS schema-deps
FROM runtime-deps AS api
USER root
WORKDIR /app
RUN --mount=from=schema-deps,source=/usr/local/lib/python3.12/site-packages,target=/tmp/schema-deps,ro \
    cd /tmp/schema-deps && cp -a attr attrs attrs-*.dist-info jsonschema jsonschema-*.dist-info \
    jsonschema_specifications jsonschema_specifications-*.dist-info referencing referencing-*.dist-info \
    rpds rpds_py-*.dist-info /usr/local/lib/python3.12/site-packages/ && pip check
COPY backend/*.py backend/requirements.txt ./backend/
# Validated build-time catalog (loaded and re-validated at startup; read-only, no runtime source needed).
COPY --from=catalog-snapshot --chmod=0444 /catalog/catalog.snapshot.json ./catalog.snapshot.json
# DP-06B-I: build-time quality inventory (validated against the catalog above; the API never parses dbt or the repository).
COPY --from=catalog-snapshot --chmod=0444 /catalog/quality.inventory.json ./quality.inventory.json
COPY warehouse/__init__.py warehouse/gold_validation.py ./warehouse/
COPY contracts/openapi.yaml contracts/forecasting-lab-artifact.schema.json ./contracts/
COPY lab/protocol.json lab/v2_provenance.json ./lab/
RUN --mount=type=bind,source=requirements-dbt.txt,target=/tmp/warehouse-requirements.txt,ro python - <<'PY'
from importlib.metadata import version
from importlib.util import find_spec
from pathlib import Path

api = dict(line.split("==") for line in Path("backend/requirements.txt").read_text().splitlines())
warehouse = dict(line.split("==") for line in Path("/tmp/warehouse-requirements.txt").read_text().splitlines())
for package in ("attrs", "jsonschema", "jsonschema-specifications", "referencing", "rpds-py"):
    api[package] = warehouse[package]
for package, expected in api.items():
    if version(package) != expected:
        raise RuntimeError(f"Wrong installed version for {package}")
for module in ("numpy", "scipy", "pandas", "statsmodels", "xgboost", "lightgbm"):
    if find_spec(module) is not None:
        raise RuntimeError(f"Unexpected ML module {module}")
PY
USER 65534:65534
CMD ["python", "-m", "uvicorn", "backend.api:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log", "--no-proxy-headers"]

FROM api AS publisher
COPY lab/publish_artifact.py ./lab/
ENTRYPOINT ["python", "-m", "lab.publish_artifact"]

# DP8-02: the evaluator keeps its own frozen runtime (the 449a769 API pins in lab/v2_provenance.json), never api-base,
# so API-only packages such as SQLGlot cannot enter the strictly compared manifest.
FROM python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016 AS lab
WORKDIR /app
COPY lab/runtime-requirements.txt ./lab/
RUN pip install --no-cache-dir -q -r lab/runtime-requirements.txt && pip check
ENV OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 MKL_NUM_THREADS=1 PYTHONDONTWRITEBYTECODE=1
COPY lab/requirements.txt ./lab/
RUN apt-get update -qq && apt-get install -y --no-install-recommends libgomp1=14.2.0-19 \
    && pip install --only-binary=:all: --no-cache-dir -q -r lab/requirements.txt && pip check
COPY backend/__init__.py backend/main.py backend/queries.py backend/forecast.py ./backend/
COPY contracts/openapi.yaml ./contracts/
COPY lab/__init__.py lab/benchmark.py lab/models.py lab/test_lab.py lab/protocol.json lab/v2_provenance.json ./lab/
USER 65534:65534
CMD ["python", "-m", "lab.benchmark"]
