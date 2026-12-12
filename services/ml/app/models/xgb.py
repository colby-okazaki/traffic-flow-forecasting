"""Gradient-boosted trees (XGBoost) over the features in app.features.

One model is trained per target (flow or average speed). Each is saved as a versioned artifact
directory:

    MODEL_DIR/xgboost/<version>/          flow model
    MODEL_DIR/xgboost-speed/<version>/    speed model
        model.json   the booster
        meta.json    target, feature names, parameters, training data and metrics

Versions are UTC timestamps, so the newest artifact sorts last. `python -m app.train` writes them.
"""

from __future__ import annotations

import json
import math
import os
import shutil
from datetime import datetime, timezone
from pathlib import Path
from typing import TYPE_CHECKING, Any, Sequence

import numpy as np

from ..features import FEATURE_NAMES, Features, Series, build_features, epoch_seconds
from .base import ForecastPoint, Observation, Target

if TYPE_CHECKING:
    import xgboost as xgb

NAME = "xgboost"


def predict_values(booster: xgb.Booster, features: Features) -> np.ndarray:
    """Model output in the series' units. NaN features are treated as missing, which XGBoost handles natively."""
    normalised = booster.inplace_predict(features.X)
    return np.maximum(normalised * features.scale, 0.0)


class XGBoostForecaster:
    name = NAME

    def __init__(self, booster: xgb.Booster, version: str, feature_names: Sequence[str], target: Target = "flow") -> None:
        if tuple(feature_names) != FEATURE_NAMES:
            raise ValueError(f"artifact {version} was trained on different features; retrain it")
        self.booster = booster
        self.version = version
        self.target = target

    @classmethod
    def load(cls, path: Path) -> XGBoostForecaster:
        import xgboost as xgb  # imported lazily so the service runs without it

        meta = json.loads((path / "meta.json").read_text())
        booster = xgb.Booster()
        booster.load_model(path / "model.json")
        return cls(booster, meta["version"], meta["feature_names"], meta.get("target", "flow"))

    def _forecast(self, series: Series, origins: np.ndarray, horizons: Sequence[int]) -> list[ForecastPoint]:
        features = build_features(series, origins, horizons)
        values = predict_values(self.booster, features)
        return [
            ForecastPoint(
                target_time=datetime.fromtimestamp(int(t), tz=timezone.utc),
                horizon_minutes=int(h),
                predicted_value=round(float(v), 1),
            )
            for t, h, v in zip(features.target_time, features.horizon, values)
        ]

    def predict(self, history: Sequence[Observation], horizons_minutes: Sequence[int]) -> list[ForecastPoint]:
        if not history:
            raise ValueError("history must not be empty")
        series = Series.from_observations(history)
        return self._forecast(series, np.array([len(series) - 1]), horizons_minutes)

    def predict_at_cutoffs(
        self, history: Sequence[Observation], horizons_minutes: Sequence[int], cutoffs: Sequence[datetime]
    ) -> list[ForecastPoint]:
        """Batch version of calling predict() on the readings strictly before each cutoff."""
        series = Series.from_observations(history)
        cut = np.array([math.ceil(epoch_seconds(c)) for c in cutoffs], dtype=np.int64)
        origins = np.unique(np.searchsorted(series.times, cut, side="left") - 1)
        origins = origins[origins >= 0]
        if len(origins) == 0:
            return []
        return self._forecast(series, origins, horizons_minutes)


def artifact_root(model_dir: Path, target: Target = "flow") -> Path:
    """Flow models keep the original `xgboost/` directory; other targets get their own."""
    return model_dir / (NAME if target == "flow" else f"{NAME}-{target}")


def latest_artifact(model_dir: Path, target: Target = "flow") -> Path | None:
    """The newest complete artifact directory for `target`, or None."""
    root = artifact_root(model_dir, target)
    if not root.is_dir():
        return None
    complete = [
        p for p in root.iterdir() if not p.name.startswith(".") and (p / "meta.json").is_file() and (p / "model.json").is_file()
    ]
    return max(complete, key=lambda p: p.name, default=None)


def save_artifact(booster: xgb.Booster, meta: dict[str, Any], model_dir: Path) -> Path:
    """Write the artifact to a temporary directory, then rename it into place, so readers never see half of one."""
    root = artifact_root(model_dir, meta.get("target", "flow"))
    root.mkdir(parents=True, exist_ok=True)
    final = root / meta["version"]
    staging = root / f".{meta['version']}.tmp"
    shutil.rmtree(staging, ignore_errors=True)
    staging.mkdir()
    booster.save_model(staging / "model.json")
    (staging / "meta.json").write_text(json.dumps(meta, indent=2) + "\n")
    os.replace(staging, final)
    return final
