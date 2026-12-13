from __future__ import annotations

import logging
import os
from pathlib import Path

from .models.base import TARGETS, Forecaster, Target
from .models.baseline import SeasonalAverageForecaster
from .models.persistence import PersistenceForecaster
from .models.xgb import NAME as XGBOOST, XGBoostForecaster, latest_artifact

log = logging.getLogger(__name__)


class ModelRegistry:
    """Maps (target, model name) to forecasters.

    The baselines are registered in code and forecast any target. A trained XGBoost model is
    loaded per target from the newest artifact in `model_dir`, and swapped in as soon as a newer
    one appears, so publishing a retrained model needs no restart.
    """

    def __init__(self, model_dir: str | Path | None = None) -> None:
        self._models: dict[tuple[Target, str], Forecaster] = {}
        self._model_dir = Path(model_dir) if model_dir else None
        self._failed_artifacts: set[Path] = set()

    def register(self, model: Forecaster, targets: tuple[Target, ...] = TARGETS) -> None:
        for target in targets:
            self._models[(target, model.name)] = model

    def get(self, name: str, target: Target = "flow") -> Forecaster | None:
        if name == XGBOOST:
            self._refresh_trained(target)
        return self._models.get((target, name))

    def list(self) -> list[dict[str, str]]:
        for target in TARGETS:
            self._refresh_trained(target)
        return [{"name": m.name, "version": m.version, "target": t} for (t, _), m in self._models.items()]

    def _refresh_trained(self, target: Target) -> None:
        if self._model_dir is None:
            return
        path = latest_artifact(self._model_dir, target)
        current = self._models.get((target, XGBOOST))
        if path is None or (current is not None and current.version == path.name) or path in self._failed_artifacts:
            return
        try:
            self._models[(target, XGBOOST)] = XGBoostForecaster.load(path)
            log.info("loaded %s %s model %s", XGBOOST, target, path.name)
        except Exception:  # noqa: BLE001 - a bad artifact must not take the baselines down with it
            self._failed_artifacts.add(path)
            log.exception("could not load %s artifact %s", XGBOOST, path)


def default_registry(model_dir: str | Path | None = None) -> ModelRegistry:
    registry = ModelRegistry(model_dir if model_dir is not None else os.environ.get("MODEL_DIR"))
    registry.register(SeasonalAverageForecaster())
    registry.register(PersistenceForecaster())
    return registry
