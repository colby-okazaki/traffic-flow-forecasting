"""Train the XGBoost forecasters, score them walk-forward against both baselines, and publish them.

    python -m app.train                      # flow and speed models; reads DATABASE_URL and MODEL_DIR
    python -m app.train --targets speed      # just the speed model
    python -m app.train --evaluate-only      # print the scores, save nothing

One model is trained per target: flow (veh/h) and average speed (mph). Speed models are also scored
on the congestion level (free, slow, congested) their forecasts put on the map.

How it is scored: the newest `folds x fold_days` days of data are split into consecutive test
windows. For each window a fresh model is trained only on examples whose target time is before
the window starts, then scored on every forecast made from inside the window. The seasonal-average
baseline and last-value persistence are scored on exactly the same forecasts.

Publishing writes a versioned artifact to MODEL_DIR (the model service picks it up without a
restart) and records the version, parameters and scores in the model_versions table.
"""

from __future__ import annotations

import argparse
import os
import sys
from dataclasses import dataclass, fields
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping, Sequence

import numpy as np

from . import congestion
from .features import DAY, FEATURE_NAMES, Series, build_features, persistence, seasonal_baseline
from .models.base import TARGETS, UNITS, Target
from .models.xgb import NAME, predict_values, save_artifact

PARAMS: dict[str, Any] = {
    "objective": "reg:squarederror",
    "eta": 0.05,
    "max_depth": 6,
    "min_child_weight": 10,
    "subsample": 0.8,
    "colsample_bytree": 0.8,
    "tree_method": "hist",
    "eval_metric": "mae",
    "seed": 42,
}
MAX_ROUNDS = 2000
EARLY_STOPPING_ROUNDS = 50
VALIDATION_DAYS = 7  # newest slice of the training data, used only to pick the number of trees
MODELS = ("xgboost", "baseline", "persistence")


@dataclass(frozen=True)
class Dataset:
    """Training examples from every sensor, one row per (origin, horizon) with a known actual."""

    X: np.ndarray
    y: np.ndarray  # actual value divided by scale (the training target)
    scale: np.ndarray
    actual: np.ndarray  # veh/h or mph
    baseline: np.ndarray  # seasonal-average forecast, same units
    persistence: np.ndarray  # last-value forecast, same units
    origin_time: np.ndarray
    target_time: np.ndarray
    horizon: np.ndarray
    sensor: np.ndarray  # index of the sensor in the order the series were given

    def __len__(self) -> int:
        return len(self.y)

    @property
    def sensors(self) -> int:
        return len(np.unique(self.sensor))

    def subset(self, mask: np.ndarray) -> Dataset:
        return Dataset(**{f.name: getattr(self, f.name)[mask] for f in fields(self)})


def build_dataset(series_by_sensor: Mapping[str, Series], horizons: Sequence[int], min_history_days: float) -> Dataset:
    """Every origin with at least `min_history_days` of history, for every horizon whose actual is known."""
    parts: list[dict[str, np.ndarray]] = []
    for index, series in enumerate(series_by_sensor.values()):
        if len(series) == 0:
            continue
        origins = np.nonzero(series.times - series.times[0] >= min_history_days * DAY)[0]
        if len(origins) == 0:
            continue
        f = build_features(series, origins, horizons)
        actual = series.value_at(f.target_time)
        known = ~np.isnan(actual)
        parts.append(
            {
                "X": f.X[known],
                "y": (actual / f.scale)[known],
                "scale": f.scale[known],
                "actual": actual[known],
                "baseline": seasonal_baseline(f)[known],
                "persistence": persistence(f)[known],
                "origin_time": f.origin_time[known],
                "target_time": f.target_time[known],
                "horizon": f.horizon[known],
                "sensor": np.full(int(known.sum()), index),
            }
        )
    if not parts:
        raise ValueError(f"no sensor has {min_history_days} days of history to train on")
    return Dataset(**{f.name: np.concatenate([p[f.name] for p in parts]) for f in fields(Dataset)})


def fit(ds: Dataset, params: Mapping[str, Any] = PARAMS) -> tuple[Any, int]:
    """Pick the number of trees on the newest VALIDATION_DAYS, then refit on all of `ds`."""
    import xgboost as xgb

    cutoff = ds.target_time.max() - VALIDATION_DAYS * DAY
    train, valid = ds.target_time < cutoff, ds.origin_time >= cutoff
    rounds = 300
    if train.any() and valid.any():
        probe = xgb.train(
            dict(params),
            xgb.DMatrix(ds.X[train], label=ds.y[train]),
            num_boost_round=MAX_ROUNDS,
            evals=[(xgb.DMatrix(ds.X[valid], label=ds.y[valid]), "valid")],
            early_stopping_rounds=EARLY_STOPPING_ROUNDS,
            verbose_eval=False,
        )
        rounds = probe.best_iteration + 1
    booster = xgb.train(dict(params), xgb.DMatrix(ds.X, label=ds.y), num_boost_round=rounds)
    return booster, rounds


def error_metrics(predicted: np.ndarray, actual: np.ndarray) -> dict[str, float | int | None]:
    """Same definitions as the API's comparison endpoint: MAPE skips zero actuals."""
    err = predicted - actual
    nonzero = actual != 0
    return {
        "n": int(len(err)),
        "mae": round(float(np.mean(np.abs(err))), 2) if len(err) else None,
        "rmse": round(float(np.sqrt(np.mean(err * err))), 2) if len(err) else None,
        "mape": round(float(np.mean(np.abs(err[nonzero] / actual[nonzero])) * 100), 2) if nonzero.any() else None,
    }


def free_flow_speeds(train: Dataset, sensors: np.ndarray) -> np.ndarray:
    """Each row's free-flow speed: its sensor's 85th-percentile speed in the training data (NaN if unseen)."""
    reference = {
        s: np.percentile(train.actual[train.sensor == s], congestion.FREE_FLOW_PERCENTILE) for s in np.unique(train.sensor)
    }
    return np.array([reference.get(s, np.nan) for s in sensors])


def walk_forward(
    ds: Dataset, folds: int, fold_days: float, params: Mapping[str, Any] = PARAMS, target: Target = "flow"
) -> dict[str, Any]:
    """Score XGBoost and both baselines on `folds` consecutive test windows at the end of the data.

    For speed, also scores the congestion level each forecast implies against the level that happened.
    """
    end = int(ds.origin_time.max()) + 1
    width = int(fold_days * DAY)
    predictions = {m: [] for m in MODELS}
    actual, horizon, free_flow, fold_log = [], [], [], []
    for k in range(folds, 0, -1):
        start = end - k * width
        train = ds.subset(ds.target_time < start)
        test = ds.subset((ds.origin_time >= start) & (ds.origin_time < start + width))
        if len(train) == 0 or len(test) == 0:
            raise ValueError("not enough data for the requested folds; use fewer or shorter folds")
        booster, rounds = fit(train, params)
        fold = {"xgboost": predict_values(booster, test), "baseline": test.baseline, "persistence": test.persistence}
        for m in MODELS:
            predictions[m].append(fold[m])
        actual.append(test.actual)
        horizon.append(test.horizon)
        if target == "speed":
            free_flow.append(free_flow_speeds(train, test.sensor))
        fold_log.append(
            {
                "test_from": _iso(start),
                "test_to": _iso(start + width),
                "train_rows": len(train),
                "test_rows": len(test),
                "trees": rounds,
                "mae": {
                    str(h): {m: error_metrics(fold[m][test.horizon == h], test.actual[test.horizon == h])["mae"] for m in MODELS}
                    for h in np.unique(test.horizon).tolist()
                },
            }
        )

    pooled = {m: np.concatenate(p) for m, p in predictions.items()}
    actual_all, horizon_all = np.concatenate(actual), np.concatenate(horizon)
    by_horizon = {
        str(h): {m: error_metrics(pooled[m][horizon_all == h], actual_all[horizon_all == h]) for m in MODELS}
        for h in np.unique(horizon_all).tolist()
    }
    evaluation: dict[str, Any] = {
        "evaluation": "walk-forward",
        "target": target,
        "units": UNITS[target],
        "fold_days": fold_days,
        "folds": fold_log,
        "horizons": by_horizon,
    }
    if target == "speed":
        reference = np.concatenate(free_flow)
        known = ~np.isnan(reference)
        actual_level = congestion.levels(actual_all, reference)
        evaluation["congestion"] = {
            str(h): {
                m: congestion.level_metrics(
                    congestion.levels(pooled[m], reference)[known & (horizon_all == h)],
                    actual_level[known & (horizon_all == h)],
                )
                for m in MODELS
            }
            for h in np.unique(horizon_all).tolist()
        }
    return evaluation


def improvement(metrics: Mapping[str, Any], against: str) -> float | None:
    """Percentage MAE reduction of XGBoost against another model at one horizon."""
    ours, theirs = metrics["xgboost"]["mae"], metrics[against]["mae"]
    if ours is None or not theirs:
        return None
    return round((1 - ours / theirs) * 100, 1)


def report(evaluation: Mapping[str, Any]) -> str:
    lines = [
        f"{evaluation['target'].capitalize()} forecasts, errors in {evaluation['units']}:",
        "",
        "| Horizon | Model | MAE | RMSE | MAPE | XGBoost MAE change |",
        "| --- | --- | --- | --- | --- | --- |",
    ]
    for h, metrics in evaluation["horizons"].items():
        for m in MODELS:
            row = metrics[m]
            pct = None if m == "xgboost" else improvement(metrics, m)
            change = "" if pct is None else f"{-pct:+.1f}%"
            lines.append(f"| {h} min | {m} | {row['mae']} | {row['rmse']} | {row['mape']}% | {change} |")
    lines += ["", "| Test window | " + " | ".join(f"{h} min XGBoost / baseline / persistence MAE" for h in evaluation["horizons"]) + " |"]
    lines += ["| --- |" + " --- |" * len(evaluation["horizons"])]
    for fold in evaluation["folds"]:
        cells = [" / ".join(str(fold["mae"][h][m]) for m in MODELS) for h in evaluation["horizons"]]
        lines.append(f"| {fold['test_from'][:10]} to {fold['test_to'][:10]} | " + " | ".join(cells) + " |")
    if "congestion" in evaluation:
        lines += [
            "",
            "| Horizon | Model | Level accuracy | Slowdowns | Slowdowns forecast | Slowdown forecasts right |",
            "| --- | --- | --- | --- | --- | --- |",
        ]
        for h, metrics in evaluation["congestion"].items():
            for m in MODELS:
                row = metrics[m]
                lines.append(
                    f"| {h} min | {m} | {row['accuracy']}% | {row['slowdowns']} | {row['slowdown_recall']}% | {row['slowdown_precision']}% |"
                )
    return "\n".join(lines)


COLUMNS: dict[Target, str] = {"flow": "flow_vph", "speed": "speed_mph"}


def load_series(conn: Any, sources: Sequence[str], target: Target = "flow") -> dict[str, Series]:
    """Every sensor's readings of `target`. Readings without a speed (no vehicles passed) are left out for speed."""
    column = COLUMNS[target]
    rows: dict[str, tuple[list[int], list[float]]] = {}
    with conn.cursor() as cur:
        cur.execute(
            f"""SELECT r.sensor_id, extract(epoch FROM r.observed_at)::bigint, r.{column}
                  FROM readings r JOIN sensors s ON s.id = r.sensor_id
                 WHERE s.source = ANY(%s) AND r.{column} IS NOT NULL
                 ORDER BY r.sensor_id, r.observed_at""",
            (list(sources),),
        )
        for sensor_id, t, value in cur:
            times, values = rows.setdefault(sensor_id, ([], []))
            times.append(t)
            values.append(float(value))
    return {s: Series(np.array(t, dtype=np.int64), np.array(v, dtype=np.float64)) for s, (t, v) in rows.items()}


def register(conn: Any, version: str, rounds: int, metrics: Mapping[str, Any], target: Target = "flow") -> None:
    """Record the version and make it the active one for its target, in one transaction."""
    from psycopg.types.json import Jsonb

    with conn.transaction():
        conn.execute(
            "UPDATE model_versions SET is_active = false WHERE name = %s AND target = %s AND is_active", (NAME, target)
        )
        conn.execute(
            """INSERT INTO model_versions (name, version, algorithm, target, params, metrics, is_active)
               VALUES (%s, %s, 'xgboost', %s, %s, %s, true)""",
            (NAME, version, target, Jsonb({**PARAMS, "num_boost_round": rounds}), Jsonb(metrics)),
        )


def _iso(epoch: float) -> str:
    return datetime.fromtimestamp(epoch, tz=timezone.utc).isoformat(timespec="seconds")


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Train and evaluate the XGBoost traffic forecasters")
    p.add_argument("--database-url", default=os.environ.get("DATABASE_URL"))
    p.add_argument("--model-dir", default=os.environ.get("MODEL_DIR", "models"))
    p.add_argument("--sources", default="pems", help="comma-separated sensor sources to train on")
    p.add_argument("--targets", default=",".join(TARGETS), help="comma-separated: flow, speed or both")
    p.add_argument("--horizons", default="15,30,60", help="comma-separated forecast horizons in minutes")
    p.add_argument("--folds", type=int, default=3)
    p.add_argument("--fold-days", type=float, default=7)
    p.add_argument("--min-history-days", type=float, default=7, help="history an origin needs to be used")
    p.add_argument("--evaluate-only", action="store_true", help="print the walk-forward scores; save nothing")
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if not args.database_url:
        print("DATABASE_URL is not set", file=sys.stderr)
        return 2
    targets = [t.strip() for t in args.targets.split(",") if t.strip()]
    if not targets or any(t not in TARGETS for t in targets):
        print(f"--targets must be a comma-separated subset of {', '.join(TARGETS)}", file=sys.stderr)
        return 2
    import psycopg

    sources = [s.strip() for s in args.sources.split(",") if s.strip()]
    horizons = [int(h) for h in args.horizons.split(",")]
    with psycopg.connect(args.database_url, autocommit=True) as conn:
        for target in targets:
            train_target(conn, target, sources, horizons, args)
    return 0


def train_target(conn: Any, target: Target, sources: list[str], horizons: list[int], args: argparse.Namespace) -> None:
    series = load_series(conn, sources, target)
    ds = build_dataset(series, horizons, args.min_history_days)
    print(f"\n{target}: {len(ds)} examples from {ds.sensors} of {len(series)} sensors ({', '.join(sources)}), "
          f"{_iso(ds.origin_time.min())} to {_iso(ds.origin_time.max())}")

    evaluation = walk_forward(ds, args.folds, args.fold_days, target=target)
    print(report(evaluation))
    if args.evaluate_only:
        return

    booster, rounds = fit(ds)
    version = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H-%M-%S")
    metrics = {
        **evaluation,
        "sources": sources,
        "sensors": ds.sensors,
        "training_rows": len(ds),
        "data_from": _iso(ds.origin_time.min()),
        "data_to": _iso(ds.target_time.max()),
    }
    meta = {
        "name": NAME,
        "target": target,
        "version": version,
        "trained_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "feature_names": list(FEATURE_NAMES),
        "params": PARAMS,
        "num_boost_round": rounds,
        "horizons": horizons,
        "metrics": metrics,
    }
    path = save_artifact(booster, meta, Path(args.model_dir))
    register(conn, version, rounds, metrics, target)
    print(f"published {NAME} {target} {version} ({rounds} trees) to {path}")


if __name__ == "__main__":
    sys.exit(main())
