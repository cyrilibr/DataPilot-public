"""Fixed eight-step candidates. Inputs always end before the prediction origin."""

import json
from math import isfinite
from pathlib import Path
from time import perf_counter_ns

import lightgbm as lgb
import numpy as np
import xgboost as xgb
from statsmodels.tsa.arima.model import ARIMA

PROTOCOL = json.loads(Path(__file__).with_name("protocol.json").read_text())
H = PROTOCOL["horizon"]


def features(y):
    a, b, c, d = y
    return [d, d - c, c - b, d - (a + b + c + d) / 4]


def fit_tree(name, train, rounds):
    x = np.array([features(train[t - 4:t]) for t in range(4, len(train))], dtype=float)
    delta = np.diff(np.asarray(train, dtype=float))[3:]
    spec = PROTOCOL["trees"]
    params = dict(learning_rate=spec["learning_rate"], max_depth=spec["depth"], seed=PROTOCOL["seed"])
    threads = PROTOCOL["threads"]
    if name == "xgboost":
        params.update(objective="reg:squarederror", tree_method="hist", nthread=threads,
                      min_child_weight=spec["min_leaf"])
        booster = xgb.train(params, xgb.DMatrix(x, label=delta, nthread=threads), rounds)
        predict = booster.inplace_predict
    else:
        params.update(objective="regression", num_leaves=4, min_data_in_leaf=spec["min_leaf"],
                      num_threads=threads, deterministic=True, force_col_wise=True, verbosity=-1)
        booster = lgb.train(params, lgb.Dataset(x, label=delta), num_boost_round=rounds)

        def predict(row):
            return booster.predict(row, num_threads=threads)

    def simulate():
        history = list(train[-4:])
        for _ in range(H):
            row = np.array([features(history[-4:])], dtype=float)
            history.append(nonnegative(history[-1] + float(predict(row)[0])))
        return history[4:]

    return simulate


def nonnegative(value):
    if not isfinite(value):
        raise ValueError("Non-finite prediction")
    return max(0.0, float(value))


def fit(name, train, config):
    if name == "naive" or min(train) == max(train):
        return lambda: [train[-1]] * H
    if name == "mean4":
        window = config["window"]
        level = sum(train[-window:]) / window
        return lambda: [level] * H
    if name in ("ses", "holt"):
        alpha, beta, phi = config["alpha"], config.get("beta", 0), config.get("phi", 0)
        level, slope = train[0], 0
        for y in train[1:]:
            previous = level
            level = alpha * y + (1 - alpha) * (previous + phi * slope)
            slope = beta * (level - previous) + (1 - beta) * phi * slope
        return lambda: [level + slope * sum(phi ** i for i in range(1, h + 1)) for h in range(1, H + 1)]
    if name == "arima":
        if len(set(np.diff(train))) == 1:
            raise ValueError("Degenerate constant differences in ARIMA training")
        model = ARIMA(np.asarray(train, dtype=float), order=tuple(config["order"]), trend=config["trend"])
        result = model.fit()
        if not result.mle_retvals["converged"] or not np.isfinite(result.params).all():
            raise ValueError("ARIMA fit failed")
        return lambda: result.forecast(steps=H)
    if name in ("xgboost", "lightgbm"):
        return fit_tree(name, train, config["rounds"])
    raise ValueError("Unknown model")


def forecast(name, train, config):
    start = perf_counter_ns()
    model = fit(name, train, config)
    fitted = perf_counter_ns()
    values = [nonnegative(y) for y in model()]
    end = perf_counter_ns()
    if len(values) != H:
        raise ValueError("Incomplete path")
    return values, {"fit_ms": (fitted - start) / 1e6, "inference_ms": (end - fitted) / 1e6}
