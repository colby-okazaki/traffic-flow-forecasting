from __future__ import annotations

import logging
import os
from pathlib import Path

from .models.base import Forecaster
from .models.baseline import SeasonalAverageForecaster
from .models.persistence import PersistenceForecaster
from .models.xgb import NAME as XGBOOST, XGBoostForecaster, latest_artifact

log = logging.getLogger(__name__)


class ModelRegistry:
    """Maps model names to forecasters.

    The baselines are registered in code. A trained XGBoost model is loaded from the newest
    artifact in `model_dir`, and swapped in as soon as a newer one appears, so publishing a
    retrained model needs no restart.
    """

    def __init__(self, model_dir: str | Path | None = None) -> None:
        self._models: dict[str, Forecaster] = {}
        self._model_dir = Path(model_dir) if model_dir else None
        self._failed_artifact: str | None = None

    def register(self, model: Forecaster) -> None:
        self._models[model.name] = model

    def get(self, name: str) -> Forecaster | None:
        if name == XGBOOST:
            self._refresh_trained()
        return self._models.get(name)

    def list(self) -> list[dict[str, str]]:
        self._refresh_trained()
        return [{"name": m.name, "version": m.version} for m in self._models.values()]

    def _refresh_trained(self) -> None:
        if self._model_dir is None:
            return
        path = latest_artifact(self._model_dir)
        current = self._models.get(XGBOOST)
        if path is None or (current is not None and current.version == path.name) or path.name == self._failed_artifact:
            return
        try:
            self._models[XGBOOST] = XGBoostForecaster.load(path)
            log.info("loaded %s model %s", XGBOOST, path.name)
        except Exception:  # noqa: BLE001 - a bad artifact must not take the baselines down with it
            self._failed_artifact = path.name
            log.exception("could not load %s artifact %s", XGBOOST, path)


def default_registry(model_dir: str | Path | None = None) -> ModelRegistry:
    registry = ModelRegistry(model_dir if model_dir is not None else os.environ.get("MODEL_DIR"))
    registry.register(SeasonalAverageForecaster())
    registry.register(PersistenceForecaster())
    return registry
