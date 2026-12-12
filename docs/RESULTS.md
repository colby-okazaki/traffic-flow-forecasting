# Results

Every number on this page is measured, with the date and the method, so it can be reproduced and checked.

## Los Angeles: waiting for history

The project forecasts Los Angeles County freeways from the Caltrans PeMS District 7 feed. That feed keeps only the last ~35 minutes, and there is no public archive of it, so history exists only from when the poller started (December 7, 2026). A walk-forward evaluation uses a sensor only once it has a week of history, then tests on three one-week windows, so the first meaningful results need about four weeks of data.

Until then, this page claims no accuracy for the trained model. Results will be added here, with their date, once that data exists.

## How the evaluation works

```bash
docker compose run --rm train --evaluate-only
```

It runs once for flow (vehicles per hour) and once for average speed (mph).

- The last 21 days are split into three consecutive 7-day test windows.
- For each window, a fresh XGBoost model is trained only on examples whose actual value was known before the window started. The number of trees is picked by early stopping on the newest 7 days of that training data, never on the test window.
- Each model is then scored on every forecast made from inside its window, at 15, 30 and 60 minutes ahead.
- The two baselines are scored on exactly the same forecasts:
  - **Seasonal average:** the mean at the same weekday and 15-minute slot over the previous 4 weeks (the `baseline` model; a test checks that the training code reproduces it exactly).
  - **Last value:** the value stays at its latest reading (`persistence`).
- Hyperparameters were set once, before any evaluation, and are not tuned against test results: learning rate 0.05, max depth 6, min child weight 10, 80% row and column subsampling, squared-error objective on the value divided by the sensor's 4-week mean.

Errors are reported as MAE, RMSE and MAPE, pooled over the three test windows and per window.

### Congestion levels

Speed models are also scored on the congestion level their forecasts imply, the same levels the API reports for the map. Each speed is compared with the sensor's free-flow speed (the 85th percentile of its speeds in that window's training data):

| Level | Speed | Map colour |
| --- | --- | --- |
| Moving freely | 85% of free-flow speed or more | green |
| Slow | 50% to 85% | yellow |
| Congested | below 50% | red |

For each model and horizon the report gives the share of forecasts at the right level, and for slowdowns (slow or congested) the share of real slowdowns that were forecast (recall) and the share of forecast slowdowns that happened (precision).

### Known limits

- **Measured detectors only.** At any moment most PeMS stations are Caltrans estimates rather than measurements. Those rows are skipped, so the model is trained and scored only on the roughly 200 stations that are measuring.
- **Time zone.** Weekday and time-of-day features are computed in UTC, as in the seasonal baseline, so they shift by an hour at daylight-saving changes.
- **The published model is trained on all the data.** After the evaluation, the published model is retrained on everything, so backtesting it in the dashboard over its training period scores it on data it has seen. The dashboard says so when that happens.
