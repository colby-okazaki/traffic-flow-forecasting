from .base import Source
from .synthetic import SyntheticSource

# Batch sources for `python -m ingest.main`. The live Los Angeles feed (Caltrans PeMS) runs as `python -m ingest.live`.
SOURCES: dict[str, type] = {"synthetic": SyntheticSource}


def get_source(name: str, **kwargs) -> Source:
    """Look up a data source by name."""
    if name not in SOURCES:
        raise ValueError(f"Unknown source '{name}'. Available: {', '.join(sorted(SOURCES))}")
    return SOURCES[name](**kwargs)


__all__ = ["SOURCES", "Source", "SyntheticSource", "get_source"]
