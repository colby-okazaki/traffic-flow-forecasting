from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from app.backtest import backfill_predictions, rolling_backtest
from app.main import create_app
from app.models.base import Observation
from app.models.baseline import SeasonalAverageForecaster
from app.models.persistence import PersistenceForecaster

MONDAY = datetime(2026, 11, 2, tzinfo=timezone.utc)


def weekly_series(weeks: int, interval_min: int = 15) -> list[Observation]:
    """Perfectly periodic series: flow depends only on weekday and hour."""
    out = []
    t = MONDAY
    end = MONDAY + timedelta(weeks=weeks)
    while t < end:
        out.append(Observation(observed_at=t, value=float(t.weekday() * 100 + t.hour * 10)))
        t += timedelta(minutes=interval_min)
    return out


class TestBaseline:
    def test_uses_same_weekday_and_slot(self):
        history = weekly_series(weeks=2)
        [point] = SeasonalAverageForecaster().predict(history, [60])
        target = history[-1].observed_at + timedelta(minutes=60)
        assert point.target_time == target
        assert point.predicted_value == target.weekday() * 100 + target.hour * 10

    def test_falls_back_to_last_value_with_no_matching_slot(self):
        history = [Observation(MONDAY, 500.0)]
        [point] = SeasonalAverageForecaster().predict(history, [30])
        assert point.predicted_value == 500.0

    def test_rejects_empty_history(self):
        with pytest.raises(ValueError):
            SeasonalAverageForecaster().predict([], [15])

    def test_backtest_is_exact_on_periodic_data(self):
        series = weekly_series(weeks=3)
        result = rolling_backtest(SeasonalAverageForecaster(), series, horizon_minutes=15, min_history=96 * 7, step=4)
        assert result.n > 0
        assert result.mae == 0


class TestPersistence:
    def test_repeats_the_last_reading_at_every_horizon(self):
        history = weekly_series(weeks=1)
        points = PersistenceForecaster().predict(history, [15, 60])
        assert [p.predicted_value for p in points] == [history[-1].value] * 2
        assert [p.target_time for p in points] == [history[-1].observed_at + timedelta(minutes=m) for m in (15, 60)]

    def test_rejects_empty_history(self):
        with pytest.raises(ValueError):
            PersistenceForecaster().predict([], [15])


class LastValueModel:
    """Predicts the last visible value, which makes leakage easy to detect."""

    name = "last"
    version = "t"

    def predict(self, history, horizons_minutes):
        from app.models.base import ForecastPoint

        last = history[-1]
        return [ForecastPoint(last.observed_at + timedelta(minutes=h), h, last.value) for h in horizons_minutes]


class TestBackfill:
    def test_only_sees_data_before_each_cutoff(self):
        series = [Observation(MONDAY + timedelta(minutes=15 * i), float(i)) for i in range(10)]
        cutoff = MONDAY + timedelta(minutes=15 * 4)  # observations 0..3 visible
        [point] = backfill_predictions(LastValueModel(), series, [15], [cutoff])
        assert point.predicted_value == 3.0
        assert point.target_time == MONDAY + timedelta(minutes=60)

    def test_skips_cutoffs_before_any_data_and_sorts_output(self):
        series = [Observation(MONDAY + timedelta(minutes=15 * i), float(i)) for i in range(10)]
        cutoffs = [MONDAY + timedelta(hours=2), MONDAY - timedelta(hours=1), MONDAY + timedelta(hours=1)]
        points = backfill_predictions(LastValueModel(), series, [15], cutoffs)
        assert len(points) == 2
        assert points == sorted(points, key=lambda p: p.target_time)


class TestApi:
    client = TestClient(create_app())

    def test_health_lists_models_for_every_target(self):
        res = self.client.get("/health")
        assert res.status_code == 200
        models = res.json()["models"]
        assert {"name": "baseline", "version": "v1", "target": "flow"} in models
        assert {"name": "persistence", "version": "v1", "target": "speed"} in models

    def test_predict_returns_one_point_per_horizon(self):
        history = [
            {"observed_at": (MONDAY + timedelta(minutes=5 * i)).isoformat(), "flow_vph": 1000 + i}
            for i in range(12)
        ]
        res = self.client.post(
            "/predict", json={"sensor_id": "s-1", "horizons_minutes": [15, 30], "history": history}
        )
        assert res.status_code == 200
        body = res.json()
        assert body["model_version"] == "v1"
        assert [p["horizon_minutes"] for p in body["points"]] == [15, 30]

    def test_speed_forecasts_use_only_readings_with_a_speed(self):
        history = [
            {"observed_at": (MONDAY + timedelta(minutes=5 * i)).isoformat(), "flow_vph": 900, "speed_mph": 60 - i}
            for i in range(6)
        ]
        history.append({"observed_at": (MONDAY + timedelta(minutes=30)).isoformat(), "flow_vph": 0, "speed_mph": None})
        res = self.client.post(
            "/predict",
            json={"sensor_id": "s", "model": "persistence", "target": "speed", "horizons_minutes": [15], "history": history},
        )
        assert res.status_code == 200, res.text
        body = res.json()
        assert body["target"] == "speed"
        [point] = body["points"]
        assert point["predicted_value"] == 55.0  # the newest reading with a speed
        assert point["target_time"].startswith("2026-11-02T00:40")

    def test_speed_forecast_without_any_speed_is_422(self):
        history = [{"observed_at": MONDAY.isoformat(), "flow_vph": 0}]
        res = self.client.post("/predict", json={"sensor_id": "s", "target": "speed", "history": history})
        assert res.status_code == 422
        assert "speed" in res.json()["detail"]

    def test_unknown_model_is_404(self):
        res = self.client.post(
            "/predict",
            json={"sensor_id": "s", "model": "nope", "history": [{"observed_at": MONDAY.isoformat(), "flow_vph": 1}]},
        )
        assert res.status_code == 404

    def test_backfill_returns_points_per_cutoff_and_horizon(self):
        history = [
            {"observed_at": (MONDAY + timedelta(minutes=15 * i)).isoformat(), "flow_vph": 1000 + i}
            for i in range(96)
        ]
        cutoffs = [(MONDAY + timedelta(hours=h)).isoformat() for h in (6, 12, 18)]
        res = self.client.post(
            "/predict/backfill",
            json={"sensor_id": "s", "horizons_minutes": [15, 60], "history": history, "cutoffs": cutoffs},
        )
        assert res.status_code == 200
        assert len(res.json()["points"]) == 6

    @pytest.mark.parametrize(
        "body",
        [
            {"sensor_id": "s", "history": []},
            {"sensor_id": "s", "horizons_minutes": [0], "history": [{"observed_at": "2026-11-02T00:00:00Z", "flow_vph": 1}]},
            {"sensor_id": "s", "history": [{"observed_at": "2026-11-02T00:00:00Z", "flow_vph": -5}]},
            {"sensor_id": "s", "history": [{"observed_at": "2026-11-02T00:00:00Z", "flow_vph": 5, "speed_mph": 150}]},
            {"sensor_id": "s", "target": "occupancy", "history": [{"observed_at": "2026-11-02T00:00:00Z", "flow_vph": 5}]},
        ],
    )
    def test_invalid_requests_are_422(self, body):
        assert self.client.post("/predict", json=body).status_code == 422
