import numpy as np

from app.congestion import CONGESTED, FREE, SLOW, level_metrics, levels


def test_levels_compare_speed_with_free_flow():
    speeds = np.array([70, 59.5, 59.4, 35, 34.9, 0])
    assert levels(speeds, np.full(6, 70.0)).tolist() == [FREE, FREE, SLOW, SLOW, CONGESTED, CONGESTED]


def test_level_metrics_count_slowdowns_caught_and_false_alarms():
    actual = np.array([FREE, FREE, SLOW, CONGESTED, CONGESTED])
    predicted = np.array([FREE, SLOW, SLOW, SLOW, FREE])
    m = level_metrics(predicted, actual)
    assert m == {"n": 5, "accuracy": 40.0, "slowdowns": 3, "slowdown_recall": 66.7, "slowdown_precision": 66.7}


def test_level_metrics_without_slowdowns():
    m = level_metrics(np.array([FREE]), np.array([FREE]))
    assert (m["slowdown_recall"], m["slowdown_precision"], m["accuracy"]) == (None, None, 100.0)
