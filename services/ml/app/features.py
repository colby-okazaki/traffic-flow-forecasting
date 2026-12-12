"""Features for the learned forecasters, shared by training, backtests and live forecasts.

One function builds the features for every forecast origin, so a model sees exactly the same
inputs when it is trained, when it is backtested and when it forecasts live. Each origin only
sees the readings in the WINDOW_DAYS before it, which is the history the API sends with every
forecast request.

The series is either flow (veh/h) or average speed (mph); the features are the same for both.
Value features and the target are divided by the sensor's mean over that window. That puts a quiet
two-lane road and a busy freeway on the same scale, so one model can learn from (and forecast
for) every sensor, including sensors it has never seen.

Times are epoch seconds in UTC; weekday and time-of-day are UTC too, like the seasonal baseline.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Sequence

import numpy as np

from .models.base import Observation

MINUTE = 60
DAY = 24 * 60 * MINUTE
WINDOW_DAYS = 28  # the API sends four weeks of history with every forecast request
SLOT = 15 * MINUTE  # seasonal slot width, the same as the seasonal baseline
LAG_MINUTES = (15, 30, 60)
MEAN_MINUTES = (60, 180)

FEATURE_NAMES: tuple[str, ...] = (
    "last",
    *(f"lag_{m}m" for m in LAG_MINUTES),
    *(f"mean_{m}m" for m in MEAN_MINUTES),
    "seasonal_weekday",
    "seasonal_any_day",
    "seasonal_now",
    "same_time_1d",
    "same_time_7d",
    "horizon_minutes",
    "tod_sin",
    "tod_cos",
    "weekday",
    "history_days",
    "step_minutes",
)

# Columns in the series' own units (veh/h or mph); these are divided by the per-row scale.
VALUE_FEATURES = frozenset(FEATURE_NAMES[: FEATURE_NAMES.index("horizon_minutes")])


def epoch_seconds(t: datetime) -> float:
    """Epoch seconds, treating naive datetimes as UTC."""
    return (t if t.tzinfo else t.replace(tzinfo=timezone.utc)).timestamp()


@dataclass(frozen=True)
class Series:
    """One sensor's readings: whole epoch seconds (ascending, unique) and values (veh/h or mph)."""

    times: np.ndarray
    values: np.ndarray

    @classmethod
    def from_observations(cls, history: Sequence[Observation]) -> Series:
        ordered = sorted(history, key=lambda o: epoch_seconds(o.observed_at))
        times = np.array([math.floor(epoch_seconds(o.observed_at)) for o in ordered], dtype=np.int64)
        values = np.array([o.value for o in ordered], dtype=np.float64)
        return cls(times, values)

    def __len__(self) -> int:
        return len(self.times)

    def value_at(self, t: np.ndarray) -> np.ndarray:
        """Value at exactly each time in `t`, NaN where there is no reading."""
        idx = np.searchsorted(self.times, t, side="left")
        safe = np.minimum(idx, len(self.times) - 1)
        hit = (idx < len(self.times)) & (self.times[safe] == t)
        return np.where(hit, self.values[safe], np.nan)


@dataclass(frozen=True)
class Features:
    """One row per (origin, horizon), origin-major."""

    X: np.ndarray  # (rows, len(FEATURE_NAMES)); value columns are divided by `scale`
    scale: np.ndarray  # series units; multiply a normalised prediction by this to get a value
    origin_time: np.ndarray  # epoch seconds of the newest reading the forecast may use
    target_time: np.ndarray  # epoch seconds being forecast
    horizon: np.ndarray  # minutes

    def column(self, name: str) -> np.ndarray:
        return self.X[:, FEATURE_NAMES.index(name)]


class _Windows:
    """Constant-time sums over time windows, using a prefix sum of the values."""

    def __init__(self, series: Series) -> None:
        self.times = series.times
        self.prefix = np.concatenate(([0.0], np.cumsum(series.values)))

    def sum_count(self, lo: np.ndarray, hi: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        """Sum and number of readings with lo < t <= hi, element-wise. Empty when hi <= lo."""
        left = np.searchsorted(self.times, lo, side="right")
        right = np.maximum(np.searchsorted(self.times, hi, side="right"), left)
        return self.prefix[right] - self.prefix[left], right - left


def _mean(total: np.ndarray, count: np.ndarray) -> np.ndarray:
    return np.where(count > 0, total / np.maximum(count, 1), np.nan)


def build_features(series: Series, origins: np.ndarray, horizons: Sequence[int]) -> Features:
    """Features for forecasting `horizons` minutes ahead of each origin (an index into `series`).

    A row for origin i only uses readings in (t_i - WINDOW_DAYS, t_i], so nothing after the
    origin can leak into it.
    """
    if len(series) == 0:
        raise ValueError("series must not be empty")
    windows = _Windows(series)
    origins = np.asarray(origins, dtype=np.int64)
    hs = np.asarray(horizons, dtype=np.int64)

    origin_idx = np.repeat(origins, len(hs))
    t0 = series.times[origin_idx]
    h = np.tile(hs, len(origins))
    target = t0 + h * MINUTE
    window_start = t0 - WINDOW_DAYS * DAY  # exclusive

    total, count = windows.sum_count(window_start, t0)
    scale = np.maximum(total / count, 1.0)  # count >= 1: the origin is always in its own window

    def visible_at(t: np.ndarray) -> np.ndarray:
        return np.where((t <= t0) & (t > window_start), series.value_at(t), np.nan)

    def seasonal(anchor: np.ndarray, step: int, steps: int, first: int = 0) -> np.ndarray:
        """Mean of the visible readings in the anchor's 15-minute slot, `first..steps` steps back."""
        slot_start = anchor - anchor % SLOT
        acc_total = np.zeros(len(anchor))
        acc_count = np.zeros(len(anchor), dtype=np.int64)
        for k in range(first, steps + 1):
            start = slot_start - k * step
            s, c = windows.sum_count(np.maximum(start - 1, window_start), np.minimum(start + SLOT - 1, t0))
            acc_total += s
            acc_count += c
        return _mean(acc_total, acc_count)

    columns: dict[str, np.ndarray] = {
        "last": series.values[origin_idx],
        **{f"lag_{m}m": visible_at(t0 - m * MINUTE) for m in LAG_MINUTES},
        **{f"mean_{m}m": _mean(*windows.sum_count(t0 - m * MINUTE, t0)) for m in MEAN_MINUTES},
        # The seasonal baseline's own forecast: same weekday and slot as the target.
        "seasonal_weekday": seasonal(target, 7 * DAY, WINDOW_DAYS // 7),
        "seasonal_any_day": seasonal(target, DAY, WINDOW_DAYS),
        # What is normal right now, so the model can tell how unusual today is.
        "seasonal_now": seasonal(t0, 7 * DAY, WINDOW_DAYS // 7, first=1),
        "same_time_1d": visible_at(target - DAY),
        "same_time_7d": visible_at(target - 7 * DAY),
    }
    for name in VALUE_FEATURES:
        columns[name] = columns[name] / scale

    angle = 2 * np.pi * (target % DAY) / DAY
    previous = series.times[np.maximum(origin_idx - 1, 0)]
    columns.update(
        horizon_minutes=h.astype(np.float64),
        tod_sin=np.sin(angle),
        tod_cos=np.cos(angle),
        weekday=((target // DAY + 3) % 7).astype(np.float64),  # 1970-01-01 was a Thursday; Monday = 0
        history_days=(t0 - series.times[np.searchsorted(series.times, window_start, side="right")]) / DAY,
        step_minutes=np.where(origin_idx > 0, (t0 - previous) / MINUTE, np.nan),
    )

    X = np.column_stack([columns[name] for name in FEATURE_NAMES]).astype(np.float64)
    return Features(X=X, scale=scale, origin_time=t0, target_time=target, horizon=h)


def seasonal_baseline(features: Features) -> np.ndarray:
    """The seasonal-average baseline's forecast in the series' units, computed from the features.

    Same weekday and slot, then same slot on any day, then the last reading: identical to
    SeasonalAverageForecaster given WINDOW_DAYS of history.
    """
    weekday = features.column("seasonal_weekday")
    any_day = features.column("seasonal_any_day")
    last = features.column("last")
    normalised = np.where(np.isnan(weekday), np.where(np.isnan(any_day), last, any_day), weekday)
    return normalised * features.scale


def persistence(features: Features) -> np.ndarray:
    """Last-value forecast in the series' units."""
    return features.column("last") * features.scale
