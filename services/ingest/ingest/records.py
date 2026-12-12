from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime


@dataclass(frozen=True)
class SensorRecord:
    id: str
    name: str
    road: str | None
    direction: str | None
    latitude: float
    longitude: float
    lanes: int | None
    source: str
    # Miles along the road (Caltrans absolute postmile); orders a road's sensors for drawing it as a line.
    postmile: float | None = None


@dataclass(frozen=True)
class ReadingRecord:
    sensor_id: str
    observed_at: datetime | None
    flow_vph: float | None
    speed_mph: float | None
    occupancy: float | None
