import csv
import io
from zipfile import ZipFile, ZipInfo

import pytest

from warehouse.olist import HEADERS

REVIEWS = "olist_order_reviews_dataset.csv"
TRANSLATION = "product_category_name_translation.csv"
REVIEW_FIELDS = (
    "review-1", "order-1", "5", "", 'Ótimo, "chegou"\r\nNext line',
    "2018-01-08", "2018-01-09 12:00:00",
)


@pytest.fixture
def make_archive(tmp_path):
    def make(*, omitted=(), overrides=None, extra=()):
        """Build a reproducible nine-source fixture ZIP with one row per source."""
        path = tmp_path / "synthetic.zip"
        overrides = overrides or {}
        with ZipFile(path, "w") as archive:
            for name, header in HEADERS.items():
                if name in omitted:
                    continue
                stream = io.StringIO(newline="")
                writer = csv.writer(stream)
                writer.writerow(header.split(","))
                fields = REVIEW_FIELDS if name == REVIEWS else ["001"] * len(header.split(","))
                writer.writerow(fields)
                contents = overrides.get(name, stream.getvalue())
                archive.writestr(ZipInfo(name), contents)
            for name in extra:
                archive.writestr(ZipInfo(name), "")
        return path
    return make
