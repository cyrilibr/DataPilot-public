"""The verified Olist CSV contract and streaming ZIP reader."""

import csv
import hashlib
import io
from collections import Counter
from zipfile import BadZipFile, ZipFile

HEADERS = {
    "olist_customers_dataset.csv": (
        "customer_id,customer_unique_id,customer_zip_code_prefix,customer_city,customer_state"
    ),
    "olist_geolocation_dataset.csv": (
        "geolocation_zip_code_prefix,geolocation_lat,geolocation_lng,"
        "geolocation_city,geolocation_state"
    ),
    "olist_order_items_dataset.csv": (
        "order_id,order_item_id,product_id,seller_id,shipping_limit_date,price,freight_value"
    ),
    "olist_order_payments_dataset.csv": (
        "order_id,payment_sequential,payment_type,payment_installments,payment_value"
    ),
    "olist_order_reviews_dataset.csv": (
        "review_id,order_id,review_score,review_comment_title,review_comment_message,"
        "review_creation_date,review_answer_timestamp"
    ),
    "olist_orders_dataset.csv": (
        "order_id,customer_id,order_status,order_purchase_timestamp,order_approved_at,"
        "order_delivered_carrier_date,order_delivered_customer_date,order_estimated_delivery_date"
    ),
    "olist_products_dataset.csv": (
        "product_id,product_category_name,product_name_lenght,product_description_lenght,"
        "product_photos_qty,product_weight_g,product_length_cm,product_height_cm,product_width_cm"
    ),
    "olist_sellers_dataset.csv": "seller_id,seller_zip_code_prefix,seller_city,seller_state",
    "product_category_name_translation.csv": "product_category_name,product_category_name_english",
}


class ArchiveError(Exception):
    """An input error whose public message contains no source field values."""


def archive_sha256(stream):
    stream.seek(0)
    return hashlib.file_digest(stream, "sha256").hexdigest()


def validate_members(archive: ZipFile):
    names = Counter(info.filename for info in archive.infolist() if not info.is_dir())
    missing = HEADERS.keys() - names.keys()
    if missing:
        raise ArchiveError("Missing CSV files: " + ", ".join(sorted(missing)))
    for name in HEADERS:
        if names[name] != 1:
            raise ArchiveError(f"{name}: duplicate archive entry")
    if any(name.lower().endswith(".csv") and name not in HEADERS for name in names):
        raise ArchiveError("Unexpected CSV entry in the Olist archive")


def source_records(archive: ZipFile, name: str):
    """Yield the one-based logical data record number and original field strings."""
    expected = HEADERS[name].split(",")
    number = 0
    try:
        with archive.open(name) as member, io.TextIOWrapper(
            member, encoding="utf-8-sig", newline=""
        ) as stream:
            reader = csv.reader(stream, strict=True)
            if next(reader, None) != expected:
                raise ArchiveError(f"{name}: header does not match the Olist contract")
            for number, row in enumerate(reader, 1):
                if len(row) != len(expected):
                    raise ArchiveError(f"{name}: wrong field count at record {number}")
                if any("\x00" in field for field in row):
                    raise ArchiveError(f"{name}: NUL byte at record {number}")
                yield number, dict(zip(expected, row, strict=True))
    except csv.Error:
        location = f"record {number + 1}" if number else "header or first record"
        raise ArchiveError(f"{name}: malformed CSV at {location}") from None
    except UnicodeError:
        raise ArchiveError(f"{name}: CSV is not valid UTF-8") from None
    except (BadZipFile, OSError, RuntimeError, NotImplementedError):
        raise ArchiveError(f"{name}: cannot read ZIP member") from None
