import hashlib
from zipfile import ZipFile

import pytest

from conftest import REVIEWS, TRANSLATION
from warehouse.olist import ArchiveError, archive_sha256, source_records, validate_members


def test_preserves_text_and_hashes_deterministic_zip(make_archive):
    path = make_archive()
    contents = path.read_bytes()
    assert make_archive().read_bytes() == contents
    with path.open("rb") as stream:
        assert archive_sha256(stream) == hashlib.sha256(contents).hexdigest()
    with ZipFile(path) as archive:
        validate_members(archive)
        [(number, review)] = source_records(archive, REVIEWS)
    assert number == 1
    assert review["review_comment_title"] == ""
    assert review["review_comment_message"] == 'Ótimo, "chegou"\r\nNext line'
    assert review["review_score"] == "5"


@pytest.mark.parametrize(
    ("kwargs", "message"),
    [
        ({"omitted": (TRANSLATION,)}, "Missing CSV files"),
        ({"extra": ("other.csv",)}, "Unexpected CSV entry"),
    ],
)
def test_requires_expected_members(make_archive, kwargs, message):
    with ZipFile(make_archive(**kwargs)) as archive, pytest.raises(ArchiveError, match=message):
        validate_members(archive)


def test_rejects_duplicate_members(make_archive):
    with pytest.warns(UserWarning, match="Duplicate name"):
        path = make_archive(extra=(TRANSLATION,))
    with ZipFile(path) as archive, pytest.raises(ArchiveError, match="duplicate archive entry"):
        validate_members(archive)


@pytest.mark.parametrize(
    ("contents", "message"),
    [
        ("wrong_header\n", "header does not match"),
        ("product_category_name,product_category_name_english\na\n", "field count at record 1"),
        ('product_category_name,product_category_name_english\n"a,b\n', "malformed CSV"),
        ("product_category_name,product_category_name_english\na,\x00\n", "NUL byte at record 1"),
        (b"\xff", "not valid UTF-8"),
    ],
)
def test_rejects_malformed_csv(make_archive, contents, message):
    path = make_archive(overrides={TRANSLATION: contents})
    with ZipFile(path) as archive, pytest.raises(ArchiveError, match=message):
        list(source_records(archive, TRANSLATION))
