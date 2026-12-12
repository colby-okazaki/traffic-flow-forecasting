import json
from datetime import datetime, timedelta, timezone

import numpy as np
import pytest
from fastapi.testclient import TestClient

from app.backtest import backfill_predictions
from app.features import DAY, FEATURE_NAMES, Series
from app.main import create_app
from app.models.base import Observation
from app.registry import default_registry


def _xgboost_importable() -> bool:
    try:
        import xgboost  # noqa: F401
    except Exception:  # macOS raises XGBoostError, not ImportError, when libomp is missing
        return False
    return True


pytestmark = pytest.mark.skipif(not _xgboost_importable(), reason="XGBoost not importable (on macOS: brew install libomp)")

from app import train  # noqa: E402  (after the skip marker, so collection works without XGBoost)
from app.models.xgb import XGBoostForecaster, latest_artifact, save_artifact  # noqa: E402

MONDAY = datetime(2026, 11, 2, tzinfo=timezone.utc)


def synthetic_sensor(days: int, level: float, seed: int) -> Series:
    """Weekday/time-of-day pattern times a slowly drifting disturbance (AR(1)).

    The pattern rewards the seasonal baseline, the drift rewards persistence;
    a model that combines both should beat each of them.
    """
    rng = np.random.default_rng(seed)
    n = days * 96
    times = MONDAY.timestamp() + np.arange(n) * 900
    tod = (times % DAY) / DAY
    weekday = ((times // DAY + 3) % 7).astype(int)
    pattern = 1 + 0.8 * np.sin(2 * np.pi * (tod - 0.25)) * np.where(weekday >= 5, 0.5, 1.0)
    drift = np.zeros(n)
    for i in range(1, n):
        drift[i] = 0.95 * drift[i - 1] + rng.normal(0, 0.05)
    flows = np.maximum(level * pattern * (1 + drift) + rng.normal(0, level * 0.02, n), 0)
    return Series(times.astype(np.int64), flows)


@pytest.fixture(scope="module")
def dataset():
    sensors = {f"s{i}": synthetic_sensor(days=36, level=level, seed=i) for i, level in enumerate([300, 1500, 4000])}
    return sensors, train.build_dataset(sensors, [15, 30, 60], min_history_days=7)


@pytest.fixture(scope="module")
def booster(dataset):
    _, ds = dataset
    model, rounds = train.fit(ds)
    assert rounds >= 1
    return model


def history(series: Series, upto: int) -> list[Observation]:
    return [
        Observation(datetime.fromtimestamp(int(t), tz=timezone.utc), float(f))
        for t, f in zip(series.times[: upto + 1], series.values[: upto + 1])
    ]


def publish(booster, model_dir, version: str, features=FEATURE_NAMES, target="flow"):
    meta = {"name": "xgboost", "target": target, "version": version, "feature_names": list(features)}
    return save_artifact(booster, meta, model_dir)


class TestTraining:
    def test_walk_forward_beats_both_baselines(self, dataset):
        _, ds = dataset
        evaluation = train.walk_forward(ds, folds=2, fold_days=3)
        assert [f["test_rows"] > 0 for f in evaluation["folds"]] == [True, True]
        for h, metrics in evaluation["horizons"].items():
            assert metrics["xgboost"]["n"] == metrics["baseline"]["n"] == metrics["persistence"]["n"] > 0
            assert metrics["xgboost"]["mae"] < metrics["baseline"]["mae"], h
            assert metrics["xgboost"]["mae"] < metrics["persistence"]["mae"], h
        assert "| 15 min | xgboost |" in train.report(evaluation)

    def test_folds_train_only_on_targets_before_the_test_window(self, dataset, monkeypatch):
        _, ds = dataset
        seen = []
        real_fit = train.fit
        monkeypatch.setattr(train, "fit", lambda d, params=train.PARAMS: (seen.append(d.target_time.max()), real_fit(d, params))[1])
        evaluation = train.walk_forward(ds, folds=2, fold_days=3)
        starts = [datetime.fromisoformat(f["test_from"]).timestamp() for f in evaluation["folds"]]
        assert all(last_target < start for last_target, start in zip(seen, starts))

    def test_speed_evaluation_scores_congestion_levels(self, dataset):
        _, ds = dataset
        evaluation = train.walk_forward(ds, folds=1, fold_days=3, target="speed")
        assert evaluation["units"] == "mph"
        for h, metrics in evaluation["congestion"].items():
            assert metrics["xgboost"]["n"] == metrics["persistence"]["n"] == evaluation["horizons"][h]["xgboost"]["n"]
            assert 0 <= metrics["xgboost"]["accuracy"] <= 100
        assert "Level accuracy" in train.report(evaluation)
        assert "congestion" not in train.walk_forward(ds, folds=1, fold_days=3, target="flow")

    def test_needs_enough_history(self):
        with pytest.raises(ValueError, match="history"):
            train.build_dataset({"s": synthetic_sensor(days=3, level=100, seed=0)}, [15], min_history_days=7)


class TestForecaster:
    def test_round_trips_through_an_artifact(self, booster, dataset, tmp_path):
        sensors, _ = dataset
        path = publish(booster, tmp_path, "2026-12-01T00-00-00")
        assert latest_artifact(tmp_path) == path
        loaded = XGBoostForecaster.load(path)
        obs = history(sensors["s1"], upto=30 * 96)
        assert loaded.predict(obs, [15, 60]) == XGBoostForecaster(booster, "x", FEATURE_NAMES).predict(obs, [15, 60])

    def test_batch_backfill_matches_one_forecast_per_cutoff(self, booster, dataset):
        sensors, _ = dataset
        model = XGBoostForecaster(booster, "x", FEATURE_NAMES)
        obs = history(sensors["s2"], upto=32 * 96)
        cutoffs = [obs[i].observed_at + timedelta(minutes=m) for i, m in [(-300, 0), (-200, 7), (-1, 1)]]
        batch = backfill_predictions(model, obs, [15, 60], cutoffs)
        one_by_one = []
        for c in cutoffs:
            one_by_one += model.predict([o for o in obs if o.observed_at < c], [15, 60])
        assert batch == sorted(one_by_one, key=lambda p: (p.target_time, p.horizon_minutes))

    def test_forecasts_are_never_negative(self, booster):
        obs = [Observation(MONDAY + timedelta(minutes=15 * i), 0.0) for i in range(200)]
        points = XGBoostForecaster(booster, "x", FEATURE_NAMES).predict(obs, [15, 60])
        assert all(p.predicted_value >= 0 for p in points)

    def test_rejects_an_artifact_trained_on_other_features(self, booster):
        with pytest.raises(ValueError, match="retrain"):
            XGBoostForecaster(booster, "x", ["something_else"])


class TestServing:
    def test_registry_picks_up_new_versions_without_a_restart(self, booster, tmp_path):
        registry = default_registry(tmp_path)
        assert registry.get("xgboost") is None
        publish(booster, tmp_path, "2026-12-01T00-00-00")
        assert registry.get("xgboost").version == "2026-12-01T00-00-00"
        publish(booster, tmp_path, "2026-12-02T00-00-00")
        assert registry.get("xgboost").version == "2026-12-02T00-00-00"

    def test_flow_and_speed_models_load_from_separate_artifacts(self, booster, tmp_path):
        registry = default_registry(tmp_path)
        publish(booster, tmp_path, "2026-12-03T00-00-00", target="speed")
        assert registry.get("xgboost", "flow") is None
        speed = registry.get("xgboost", "speed")
        assert (speed.version, speed.target) == ("2026-12-03T00-00-00", "speed")
        publish(booster, tmp_path, "2026-12-01T00-00-00")
        assert registry.get("xgboost").version == "2026-12-01T00-00-00"
        assert {(m["name"], m["target"]) for m in registry.list()} >= {("xgboost", "flow"), ("xgboost", "speed")}

    def test_a_bad_artifact_leaves_the_other_models_working(self, booster, tmp_path):
        publish(booster, tmp_path, "2026-12-01T00-00-00", features=["old_feature"])
        registry = default_registry(tmp_path)
        assert registry.get("xgboost") is None
        assert {m["name"] for m in registry.list()} == {"baseline", "persistence"}

    def test_predict_endpoint_serves_the_trained_model(self, booster, dataset, tmp_path):
        sensors, _ = dataset
        publish(booster, tmp_path, "2026-12-01T00-00-00")
        client = TestClient(create_app(default_registry(tmp_path)))
        assert {"name": "xgboost", "version": "2026-12-01T00-00-00", "target": "flow"} in client.get("/health").json()["models"]
        obs = history(sensors["s0"], upto=29 * 96)[-28 * 96 :]
        body = {
            "sensor_id": "s0",
            "model": "xgboost",
            "horizons_minutes": [15, 30, 60],
            "history": [{"observed_at": o.observed_at.isoformat(), "flow_vph": o.value} for o in obs],
        }
        res = client.post("/predict", json=body)
        assert res.status_code == 200, res.text
        assert res.json()["model_version"] == "2026-12-01T00-00-00"
        assert [p["horizon_minutes"] for p in res.json()["points"]] == [15, 30, 60]

    def test_metadata_is_plain_json(self, booster, dataset, tmp_path):
        _, ds = dataset
        evaluation = train.walk_forward(ds, folds=1, fold_days=2)
        path = save_artifact(booster, {"name": "xgboost", "version": "v", "feature_names": list(FEATURE_NAMES), "metrics": evaluation}, tmp_path)
        assert json.loads((path / "meta.json").read_text())["metrics"]["horizons"]["15"]["xgboost"]["n"] > 0
