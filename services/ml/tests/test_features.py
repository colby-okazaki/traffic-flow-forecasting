from datetime import datetime, timedelta, timezone

import numpy as np
import pytest

from app.features import DAY, FEATURE_NAMES, WINDOW_DAYS, Series, build_features, persistence, seasonal_baseline
from app.models.base import Observation
from app.models.baseline import SeasonalAverageForecaster

MONDAY = datetime(2026, 11, 2, tzinfo=timezone.utc)


def noisy_series(days: int, interval_min: int = 15, drop: float = 0.0, seed: int = 1) -> list[Observation]:
    """Daily pattern plus noise, with a fraction of readings missing at random."""
    rng = np.random.default_rng(seed)
    out = []
    for i in range(days * 24 * 60 // interval_min):
        t = MONDAY + timedelta(minutes=interval_min * i)
        if rng.random() < drop:
            continue
        flow = 1000 + 800 * np.sin(2 * np.pi * (t.hour * 60 + t.minute) / 1440) + rng.normal(0, 50)
        out.append(Observation(t, float(max(flow, 0.0))))
    return out


def origins_after(series: Series, days: float) -> np.ndarray:
    return np.nonzero(series.times - series.times[0] >= days * DAY)[0]


class TestSeasonalBaselineEquivalence:
    @pytest.mark.parametrize("interval_min, drop", [(15, 0.0), (5, 0.1), (15, 0.3)])
    def test_matches_the_seasonal_average_model(self, interval_min, drop):
        obs = noisy_series(days=40, interval_min=interval_min, drop=drop)
        series = Series.from_observations(obs)
        horizons = [5, 15, 60, 240]
        origins = origins_after(series, 30)[::97]
        features = build_features(series, origins, horizons)
        expected = []
        for i in origins:
            t0 = obs[i].observed_at
            window = [o for o in obs[: i + 1] if o.observed_at > t0 - timedelta(days=WINDOW_DAYS)]
            expected += [p.predicted_value for p in SeasonalAverageForecaster().predict(window, horizons)]
        np.testing.assert_allclose(seasonal_baseline(features), expected, atol=0.051)  # the model rounds to 0.1

    def test_persistence_is_the_last_reading(self):
        series = Series.from_observations(noisy_series(days=2))
        features = build_features(series, np.array([10, 50]), [15, 60])
        np.testing.assert_allclose(persistence(features), np.repeat(series.values[[10, 50]], 2))


class TestNoLeakage:
    def test_features_ignore_everything_after_the_origin(self):
        obs = noisy_series(days=35, drop=0.05)
        full = Series.from_observations(obs)
        origin = len(obs) - 500
        # Same history up to the origin, completely different future.
        future_changed = Series(full.times.copy(), full.values.copy())
        future_changed.values[origin + 1 :] = 99_999.0
        a = build_features(full, np.array([origin]), [15, 60, 1440])
        b = build_features(future_changed, np.array([origin]), [15, 60, 1440])
        np.testing.assert_array_equal(a.X, b.X)
        np.testing.assert_array_equal(a.scale, b.scale)

    def test_features_ignore_readings_older_than_the_window(self):
        obs = noisy_series(days=40)
        full = Series.from_observations(obs)
        origin = len(obs) - 1
        cutoff = full.times[origin] - WINDOW_DAYS * DAY
        recent = Series(full.times[full.times > cutoff], full.values[full.times > cutoff])
        a = build_features(full, np.array([origin]), [15, 60])
        b = build_features(recent, np.array([len(recent) - 1]), [15, 60])
        np.testing.assert_allclose(a.X, b.X, equal_nan=True)


class TestFeatures:
    def test_value_features_are_scale_free(self):
        obs = noisy_series(days=10)
        small = Series.from_observations(obs)
        big = Series(small.times, small.values * 10)
        origins = origins_after(small, 8)[:50]
        a, b = build_features(small, origins, [15, 60]), build_features(big, origins, [15, 60])
        np.testing.assert_allclose(a.X, b.X, rtol=1e-9, equal_nan=True)
        np.testing.assert_allclose(b.scale, a.scale * 10)

    def test_rows_are_origin_major_with_target_times(self):
        series = Series.from_observations(noisy_series(days=1))
        f = build_features(series, np.array([3, 4]), [15, 60])
        assert f.X.shape == (4, len(FEATURE_NAMES))
        assert f.horizon.tolist() == [15, 60, 15, 60]
        assert (f.target_time - f.origin_time).tolist() == [900, 3600, 900, 3600]

    def test_calendar_features_use_the_target_time(self):
        series = Series.from_observations([Observation(MONDAY + timedelta(hours=23, minutes=45), 100.0)])
        f = build_features(series, np.array([0]), [15])  # target is Tuesday 00:00
        assert f.column("weekday")[0] == 1
        assert f.column("tod_sin")[0] == pytest.approx(0.0)
        assert f.column("tod_cos")[0] == pytest.approx(1.0)

    def test_missing_lags_and_seasonal_history_are_nan(self):
        series = Series.from_observations([Observation(MONDAY, 100.0), Observation(MONDAY + timedelta(minutes=45), 200.0)])
        f = build_features(series, np.array([1]), [15])
        assert np.isnan(f.column("lag_15m")[0])
        assert np.isnan(f.column("lag_30m")[0])
        assert f.column("mean_60m")[0] == pytest.approx(1.0)  # (100 + 200) / 2, divided by the same window mean
        assert np.isnan(f.column("seasonal_weekday")[0])
        assert f.column("step_minutes")[0] == 45
