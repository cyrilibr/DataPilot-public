"""DP-06C acceptance driver: publishes ONE synthetic publication through the real Gold publisher (dbt build,
verify_publication, quality evidence retention). Not a test of the suite: the file name keeps it out of default
collection, and it is run explicitly by infra/dp06c_acceptance.py inside the isolated `checks` container:

    DP06C_PUBLICATION=A python -m pytest tests/dp06c_driver.py

It reuses the existing synthetic fixture (tests/test_silver.fixture) and publishes with source "synthetic". A and B
differ in content, hence in archive hash and dataset version. A missing or unknown DP06C_PUBLICATION fails the run;
it never skips.
"""

import os

from test_silver import fixture
from warehouse.gold import publish

B_ROWS = {  # same shape as the `published` fixture of tests/test_api.py
    "orders": [
        "d,001,delivered,2018-01-04 01:00:00,,,2018-01-04 03:00:00,2018-01-05 00:00:00",
        "e,001,delivered,2018-01-04 01:00:00,,,,",
        "f,001,unavailable,2019-01-03 01:00:00,,,,",
    ],
    "products": ["001,,,,,,,,", "002,a,,,,,,,", "003,Z,,,,,,,"],
    "order_items": ["d,1,002,001,,10.00,1", "e,1,003,001,,10.00,0"],
}
PUBLICATIONS = {"A": None, "B": B_ROWS}


def test_publish_requested_publication(make_archive):
    name = os.environ["DP06C_PUBLICATION"]
    assert name in PUBLICATIONS, name
    assert publish(fixture(make_archive, extra_rows=PUBLICATIONS[name]), "synthetic") == "published"
