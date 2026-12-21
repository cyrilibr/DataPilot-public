"""DP-06D acceptance driver: builds the synthetic archives the isolated acceptance feeds to the REAL orchestrator.
stdlib plus `warehouse.olist` (itself stdlib only), so it runs on the CI host without a database or Docker:

    python3 tests/dp06d_driver.py DIRECTORY

Not a test module: the name keeps it out of default pytest collection. The rows copy `tests/test_silver.fixture` (the default
non-"bad" rows) and `tests/dp06c_driver.B_ROWS`; tests/dp06d_tooling_check.py fails if either copy drifts. Archives are
byte-reproducible (fixed ZIP timestamps), so the same name always has the same SHA-256.

  a  the DP-06C "A" fixture                           first publication
  b  A plus the DP-06C "B" rows                       second publication (different identity and evidence)
  u  B plus one order shaped like B's order "e"       never published on purpose (cancel, crash, timeout scenarios)
  v  u plus one more such order                       killed during dbt, the race-tolerant crash scenario
"""
import csv
import io
import sys
from pathlib import Path
from zipfile import ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]

BASE_ROWS = {
    "orders": [
        "a,001,delivered,2018-01-01 11:00:00,2018-02-30 00:00:00,,2018-01-02 12:00:00,2018-01-02 00:00:00",
        "b,001,canceled,2018-01-01 12:00:00,,,,",
        "c,001,delivered,2018-01-02 12:00:00,,,2018-01-01 12:00:00,",
    ],
    "order_items": [
        "a,1,001,001,2018-01-01 12:00:00,30.00,4.90",
        "a,2,001,001,2018-01-01 12:00:00,70,5.10",
    ],
    "order_payments": ["a,1,card,2,10.01", "a,2,voucher,1,99.99"],
    "order_reviews": [
        "r,a,1,,,bad,2018-01-02 00:00:00",
        "r,a,5,,,2018-01-01 00:00:00,2018-01-02 00:00:00",
        "r,a,4,,,2018-01-01 00:00:00,2018-01-02 00:00:00",
        "q,a,6,,,,2018-01-03 00:00:00",
        "p,b,2,,,,bad",
    ],
}
B_ROWS = {
    "orders": [
        "d,001,delivered,2018-01-04 01:00:00,,,2018-01-04 03:00:00,2018-01-05 00:00:00",
        "e,001,delivered,2018-01-04 01:00:00,,,,",
        "f,001,unavailable,2019-01-03 01:00:00,,,,",
    ],
    "products": ["001,,,,,,,,", "002,a,,,,,,,", "003,Z,,,,,,,"],
    "order_items": ["d,1,002,001,,10.00,1", "e,1,003,001,,10.00,0"],
}
U_ORDER = "g,001,delivered,2018-01-04 02:00:00,,,,"  # the shape of B's order "e", with its own id
V_ORDER = "h,001,delivered,2018-01-04 03:00:00,,,,"
REVIEWS = "olist_order_reviews_dataset.csv"
REVIEW_FIELDS = ("review-1", "order-1", "5", "", 'Ótimo, "chegou"\r\nNext line', "2018-01-08", "2018-01-09 12:00:00")


def rows_for(name):
    rows = {model: list(lines) for model, lines in BASE_ROWS.items()}
    for model, lines in ({} if name == "a" else B_ROWS).items():
        rows.setdefault(model, []).extend(lines)
    rows["orders"].extend({"u": [U_ORDER], "v": [U_ORDER, V_ORDER]}.get(name, []))
    return rows


def build_archive(name, path):
    """The nine-source ZIP of tests/conftest.make_archive with the overrides of tests/test_silver.fixture."""
    from warehouse.olist import HEADERS
    overrides = {f"olist_{model}_dataset.csv": HEADERS[f"olist_{model}_dataset.csv"] + "\n" + "\n".join(lines) + "\n"
                 for model, lines in rows_for(name).items()}
    with ZipFile(path, "w") as archive:
        for member, header in HEADERS.items():
            stream = io.StringIO(newline="")
            writer = csv.writer(stream)
            writer.writerow(header.split(","))
            writer.writerow(REVIEW_FIELDS if member == REVIEWS else ["001"] * len(header.split(",")))
            archive.writestr(ZipInfo(member), overrides.get(member, stream.getvalue()))


def build_archives(directory):
    """Writes a.zip, b.zip, u.zip and v.zip into `directory`; returns {name: archive SHA-256} (the ledger's identity)."""
    sys.path.insert(0, str(ROOT))
    from warehouse.olist import archive_sha256
    out = {}
    for name in ("a", "b", "u", "v"):
        path = Path(directory) / f"{name}.zip"
        build_archive(name, path)
        path.chmod(0o644)
        with path.open("rb") as stream:
            out[name] = archive_sha256(stream)
    return out


if __name__ == "__main__":
    print("\n".join(f"{name} {sha}" for name, sha in build_archives(sys.argv[1]).items()))
