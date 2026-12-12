from __future__ import annotations

from datetime import timedelta
from typing import Sequence

from .base import ForecastPoint, Observation


class PersistenceForecaster:
    """Baseline: flow or speed stays at its latest reading.

    Traffic changes slowly over a few minutes, so this is hard to beat at short horizons.
    A learned model has to beat both this and the seasonal average.
    """

    name = "persistence"
    version = "v1"

    def predict(self, history: Sequence[Observation], horizons_minutes: Sequence[int]) -> list[ForecastPoint]:
        if not history:
            raise ValueError("history must not be empty")
        last = history[-1]
        return [
            ForecastPoint(
                target_time=last.observed_at + timedelta(minutes=h),
                horizon_minutes=h,
                predicted_value=round(last.value, 1),
            )
            for h in horizons_minutes
        ]
