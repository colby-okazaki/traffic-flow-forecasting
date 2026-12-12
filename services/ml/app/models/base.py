from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Literal, Protocol, Sequence

Target = Literal["flow", "speed"]
TARGETS: tuple[Target, ...] = ("flow", "speed")
UNITS: dict[Target, str] = {"flow": "veh/h", "speed": "mph"}


@dataclass(frozen=True)
class Observation:
    """One reading of the series being forecast: flow in veh/h or average speed in mph."""

    observed_at: datetime
    value: float


@dataclass(frozen=True)
class ForecastPoint:
    target_time: datetime
    horizon_minutes: int
    predicted_value: float


class Forecaster(Protocol):
    """Every model (baseline, ridge, XGBoost, ...) implements this interface."""

    name: str
    version: str

    def predict(self, history: Sequence[Observation], horizons_minutes: Sequence[int]) -> list[ForecastPoint]:
        """Forecast the series at `last observation + h` for each horizon h.

        `history` is sorted oldest-first and non-empty.
        """
        ...
