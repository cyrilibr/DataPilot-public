from datetime import date, timedelta

import pytest

from backend import forecast
from test_silver import fixture
from warehouse.gold import publish

MONDAY = date(2020, 12, 28)


def daily(n):
    return [{"purchase_date": MONDAY + timedelta(days=i), "orders_placed": i} for i in range(n)]


def test_interior_weeks_across_year_and_explicit_zero():
    rows = daily(28)
    for row in rows[7:14]:
        row["orders_placed"] = 0
    first, weeks, edges = forecast.weekly_counts(rows, MONDAY, MONDAY + timedelta(days=28))
    assert first == date(2021, 1, 4)
    assert weeks == [0, sum(range(14, 21))]
    assert edges["zero_weeks"] == 1
    assert edges["leading_orders"] + sum(weeks) + edges["trailing_orders"] == sum(
        r["orders_placed"] for r in rows)


def test_missing_week_duplicate_day_and_invalid_count():
    rows = daily(28)
    end = MONDAY + timedelta(days=28)
    with pytest.raises(ValueError, match="Missing"):
        forecast.weekly_counts(rows[:7] + rows[14:], MONDAY, end)
    with pytest.raises(ValueError, match="duplicated"):
        forecast.weekly_counts([rows[1], *rows[1:]], MONDAY, end)
    for value in (None, -1, 1.5):
        rows[9]["orders_placed"] = value
        with pytest.raises(ValueError, match="Invalid"):
            forecast.weekly_counts(rows, MONDAY, end)
    with pytest.raises(ValueError, match="50 interior"):
        forecast.evaluate(MONDAY, [1] * 49)


def test_zero_volume_and_exact_ties():
    report = forecast.evaluate(MONDAY, [0] * 50)
    assert report["selected"] == "naive"
    assert report["forecast"] == [0] * 8
    for result in (report["validation"], report["holdout"]["scores"], report["folds"][0]["scores"]):
        assert all(m["mae"] == 0 and m["wape_pct"] is None for m in result.values())
    assert forecast.scores({"naive": 24}, 8, 0)["naive"]["wape_pct"] is None


def test_direct_predictions_and_pooled_wape():
    predicted = forecast.predict(list(range(26)))
    assert predicted["naive"] == [25] * 8
    assert predicted["mean4"] == [23.5] * 8
    assert predicted["knn5"] == list(range(16, 24))
    report = forecast.evaluate(MONDAY, [2] * 26 + [0] * 8 + [6] * 8 + [4] * 8)
    assert report["folds"][0]["scores"]["naive"]["wape_pct"] is None
    assert report["validation"]["naive"]["mae"] == 4
    assert report["validation"]["naive"]["wape_pct"] == pytest.approx(100 * 64 / 48)
    assert report["holdout"]["scores"]["naive"]["mae"] == 2


def test_each_origin_only_sees_earlier_observations(monkeypatch):
    weeks = list(range(53))
    seen = []
    original = forecast.predict

    def trace(train):
        seen.append(train[:])
        return original(train)

    monkeypatch.setattr(forecast, "predict", trace)
    report = forecast.evaluate(MONDAY, weeks)
    assert seen == [weeks[:29], weeks[:37], weeks[:45], weeks]
    assert report["holdout"]["cutoff"] == MONDAY + timedelta(weeks=45)
    assert report["forecast_cutoff"] == MONDAY + timedelta(weeks=53)
    changed = forecast.evaluate(MONDAY, weeks[:-8] + [9000] * 8)
    for key in ("folds", "validation", "selected"):
        assert report[key] == changed[key]
    assert report["holdout"]["predictions"] == changed["holdout"]["predictions"]
    assert report["holdout"]["scores"] != changed["holdout"]["scores"]


def test_published_synthetic_arrivals(make_archive):
    batch = fixture(make_archive, extra_rows={"orders": [
        "d,001,canceled,2018-01-08 00:00:00,,,,",
        "e,001,unavailable,2018-01-14 23:59:59,,,,",
        "f,001,delivered,2018-01-15 00:00:00,,,,",
        "g,001,approved,2019-01-01 01:00:00,,,,",
    ]})
    publish(batch, "synthetic")
    result = forecast.run()
    assert result["source"] == "synthetic"
    assert result["usage"] == "historical_evaluation_only"
    assert result["first_monday"] == date(2018, 1, 8)
    assert result["forecast_cutoff"] == date(2018, 12, 31)
    assert result["week_count"] == 51 and result["interior_orders"] == 3
    assert result["edges"]["first_eight"] == [2, 1, 0, 0, 0, 0, 0, 0]
    assert result["edges"]["leading_orders"] == 3 and result["edges"]["trailing_orders"] == 1
    assert result["edges"]["first_eight_active_days"] == 3
    assert result["edges"]["last_eight_active_days"] == 0
    assert result["holdout"]["scores"]["naive"]["wape_pct"] is None
