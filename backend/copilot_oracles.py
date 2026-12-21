"""Hand-authored guard-1 fixtures for SQLGlot 28.10.1. No registry or parser dependency."""

from types import MappingProxyType

from sqlglot import exp as e

DIGESTS = MappingProxyType({
    "meta": "9ad97b67e8e9b5ee9c5615e3e475b66d52919560d35168fe3f26a52b60752a6d",
    "total": "d81efd9475b40758a7e69f15d716445a114f11dab687d4ac8beceaf3919ae21f",
    "day": "1badad213a6a2f71149f7362b771ca99af2ffec649de51beea829c6ebca18938",
    "week": "78e005c0b509816dc9a25353dc0738d6a533582a64f83e00256f68c45ec9d182",
    "month": "d0a0e030932677e265173777bc58a51230bf98b19409f1a4caee8c2ce2254f55",
    "days": "4435111d80e4f1e0b822a9a5ac632705921a31bcdec7be2196420ef9c9134d9d",
    "codes": "c0b106333f2184ed568236573a85125dec93cff0ca6d74d8bcfc0e919a1b2d4b",
    "rank_gmv": "da02641e5c83a4c8bf9f9aac78cd3508eb021e2dbe693b9c1e63dc51e744aad0",
    "rank_items": "9851c626a6eaa898b6518032739f5bb6dfc27bc607cf4c8504583a07b388ceba",
})

_COMPONENTS = ("orders_placed", "delivered_orders", "merchandise_orders", "gmv_brl", "freight_brl",
               "canceled_orders", "delivery_time_orders", "delivery_seconds", "on_time_eligible_orders",
               "on_time_orders", "reviewed_orders", "review_score_sum")


def _id(name):
    return e.Identifier(this=name, quoted=False)


def _col(name):
    return e.Column(this=_id(name))


def _alias(node, name):
    return e.Alias(this=node, alias=_id(name))


def _qualified(node):
    return e.Dot(this=_id("pg_catalog"), expression=node)


def _call(name, *args):
    return _qualified(e.Anonymous(this=name, expressions=list(args)))


def _param(index):
    return e.Parameter(this=e.Literal.number(index))


def _cast(node, name):
    # The pinned dialect represents schema-qualified types as USERDEFINED.
    target = e.DataType(this=e.DataType.Type.USERDEFINED, kind=_qualified(_id(name)))
    return e.Cast(this=node, to=target)


def _collate(name):
    collation = e.Column(this=e.Identifier(this="C", quoted=True), table=_id("pg_catalog"), db=None, catalog=None)
    return e.Collate(this=_col(name), expression=collation)


def _order(node, descending=False):
    return e.Ordered(this=node, desc=descending, nulls_first=descending, with_fill=None)


def expected(key: str) -> e.Select:
    """Construct a fresh expected structure exclusively from the reviewed policy."""
    if key not in DIGESTS:
        raise ValueError("Unregistered statement")
    view = "v_daily_kpis"
    days = _alias(_call("count", _col("purchase_date")), "days")
    limit = e.Literal.number(1)
    clauses = {}
    if key != "meta":
        clauses["where"] = e.Where(this=e.And(
            this=e.GTE(this=_col("purchase_date"), expression=_param(1)),
            expression=e.LT(this=_col("purchase_date"), expression=_param(2))))
    if key == "meta":
        view = "v_dataset"
        projections = [_col(name) for name in ("dataset_version", "source", "published_at",
                                               "currency", "coverage_start", "coverage_end")]
        limit = e.Literal.number(2)
    elif key == "days":
        projections = [days]
    elif key == "codes":
        view = "v_daily_category_sales"
        projections = [
            _alias(_call("count", e.Distinct(expressions=[_col("category_code")])), "codes"),
            _alias(_call("max", _call("octet_length", _col("category_code"))), "code_bytes"),
            _alias(_call("max", _call("octet_length", _col("category_label"))), "label_bytes"),
        ]
    elif key in ("rank_gmv", "rank_items"):
        view = "v_daily_category_sales"
        field = "items_sold" if key == "rank_items" else "gmv_brl"
        projections = [_col("category_code"), _alias(_call("min", _collate("category_label")), "label_min"),
                       _alias(_call("max", _collate("category_label")), "label_max"),
                       _alias(_call("sum", _col(field)), "value")]
        clauses["group"] = e.Group(expressions=[_col("category_code")])
        clauses["order"] = e.Order(this=None, siblings=None, expressions=[
            _order(_call("sum", _col(field)), True), _order(_collate("category_code"))])
        limit = _param(3)
    else:
        projections = [_alias(_call("min", _col("purchase_date")), "first_day"),
                       _alias(_call("max", _col("purchase_date")), "last_day"), days]
        projections.extend(_alias(_call("sum", _col(name)), name) for name in _COMPONENTS)
        if key != "total":
            bucket = _call("date_trunc", _cast(e.Literal.string(key), "text"),
                           _cast(_col("purchase_date"), "timestamp"))
            clauses["group"] = e.Group(expressions=[bucket])
            clauses["order"] = e.Order(this=None, siblings=None,
                                       expressions=[_order(_call("min", _col("purchase_date")))])
            limit = e.Literal.number(100)
    return e.Select(kind=None, hint=None, distinct=None, operation_modifiers=None, expressions=projections,
                    limit=e.Limit(this=None, expression=limit, limit_options=None, expressions=None),
                    from_=e.From(this=e.Table(this=_id(view), db=_id("gold"), catalog=None)), **clauses)
