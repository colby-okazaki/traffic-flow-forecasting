"""Congestion levels from average speed, the way the dashboard map colours them.

A reading's level compares its speed with the sensor's free-flow speed, the 85th percentile of its
recent speeds (how fast traffic moves there when the road is clear):

    free       at least 85% of free-flow speed   green
    slow       50% to 85%                         yellow
    congested  below 50%                          red

The API uses the same definition (services/api/src/congestion.ts); keep the two in step.
"""

from __future__ import annotations

import numpy as np

FREE_FLOW_PERCENTILE = 85
SLOW_BELOW = 0.85
CONGESTED_BELOW = 0.5
FREE, SLOW, CONGESTED = 0, 1, 2


def levels(speed: np.ndarray, free_flow: np.ndarray) -> np.ndarray:
    """FREE, SLOW or CONGESTED for each speed, element-wise."""
    ratio = speed / free_flow
    return np.where(ratio < CONGESTED_BELOW, CONGESTED, np.where(ratio < SLOW_BELOW, SLOW, FREE))


def level_metrics(predicted: np.ndarray, actual: np.ndarray) -> dict[str, float | int | None]:
    """How often forecast levels match what happened. A slowdown is a slow or congested reading.

    slowdown_recall: of the slowdowns that happened, the share that were forecast as one.
    slowdown_precision: of the slowdowns forecast, the share that happened.
    """
    def pct(part: int, whole: int) -> float | None:
        return round(100 * part / whole, 1) if whole else None

    happened, forecast = actual != FREE, predicted != FREE
    hits = int((happened & forecast).sum())
    return {
        "n": int(len(actual)),
        "accuracy": pct(int((predicted == actual).sum()), len(actual)),
        "slowdowns": int(happened.sum()),
        "slowdown_recall": pct(hits, int(happened.sum())),
        "slowdown_precision": pct(hits, int(forecast.sum())),
    }
