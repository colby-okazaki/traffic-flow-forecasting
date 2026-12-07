# Results

Every number here was measured, with the date and the method, so it can be reproduced and checked.

## XGBoost vs. baselines, walk-forward (December 7, 2026)

**Data.** 12 London motorway sensors from National Highways WebTRIS (M1, M3, M4, M11, M23, M40), 15-minute readings from April 8 to June 29, 2026: 94,993 readings. A sensor's readings are only used as forecast origins once it has 7 days of history, which gives 258,046 examples (one per origin and horizon with a known actual). The 20 live Minnesota sensors had less than a week of history at the time, so none of the training or test data comes from them.

**Method.** `docker compose run --rm train` (default settings).

- The last 21 days are split into three consecutive 7-day test windows (June 8–15, June 15–22 and June 22–29).
- For each window, a fresh XGBoost model is trained only on examples whose actual flow was known before the window started. The number of trees is picked by early stopping on the newest 7 days of that training data, never on the test window.
- Each model is then scored on every forecast made from inside its window: 71,610 forecasts in total, about 23,900 per horizon.
- The two baselines are scored on exactly the same forecasts:
  - **Seasonal average:** the mean flow at the same weekday and 15-minute slot over the previous 4 weeks. This is the existing `baseline` model; a test checks that the training code reproduces it exactly.
  - **Last value:** flow stays at its latest reading (`persistence`).
- Hyperparameters were set once, before the first evaluation, and not tuned against these results: learning rate 0.05, max depth 6, min child weight 10, 80% row and column subsampling, squared-error objective on flow divided by the sensor's 4-week mean.

**Results, pooled over the three test weeks.** Errors in vehicles per hour.

| Horizon | Model | MAE | RMSE | MAPE |
| --- | --- | --- | --- | --- |
| 15 min | **XGBoost** | **107.6** | **168.0** | 16.0% |
| 15 min | Seasonal average | 154.2 | 238.0 | 25.9% |
| 15 min | Last value | 135.1 | 205.2 | **14.9%** |
| 30 min | **XGBoost** | **119.0** | **187.0** | **18.0%** |
| 30 min | Seasonal average | 154.2 | 238.1 | 26.0% |
| 30 min | Last value | 189.8 | 284.3 | 22.2% |
| 60 min | **XGBoost** | **132.3** | **206.1** | **20.3%** |
| 60 min | Seasonal average | 154.5 | 238.4 | 26.0% |
| 60 min | Last value | 293.7 | 431.4 | 34.6% |

MAE reduction of XGBoost:

| Horizon | vs. seasonal average | vs. last value |
| --- | --- | --- |
| 15 min | 30.2% | 20.3% |
| 30 min | 22.9% | 37.3% |
| 60 min | 14.4% | 55.0% |

**Per test week (MAE: XGBoost / seasonal average / last value).** XGBoost had the lowest MAE in every week at every horizon.

| Test week | 15 min | 30 min | 60 min |
| --- | --- | --- | --- |
| June 8–15 | 103.9 / 141.8 / 133.6 | 113.7 / 141.9 / 190.0 | 125.7 / 141.8 / 294.3 |
| June 15–22 | 107.0 / 160.3 / 134.3 | 118.9 / 160.3 / 189.0 | 133.3 / 160.6 / 297.1 |
| June 22–29 | 111.9 / 160.5 / 137.2 | 124.2 / 160.6 / 190.5 | 138.0 / 161.1 / 289.7 |

### Caveats

- **MAPE at 15 minutes.** Last value has a slightly lower MAPE (14.9% vs. 16.0%) even though its MAE is 26% higher. MAPE is dominated by low-flow night hours, where a small error is a large percentage and the flow barely changes in 15 minutes. XGBoost is trained on squared error, which weights busy periods more heavily.
- **One region, one season.** All test data is from London motorways in June. Accuracy on the Minnesota freeways, at other times of year and on holidays is not measured yet.
- **The live model is trained on all the data.** The published model is retrained on all 258,046 examples after the evaluation, so backtesting it on April–June data in the dashboard scores it on data it has seen. The dashboard says so when that happens. The numbers on this page come from models that had not seen their test week.
- **Time zone.** Weekday and time-of-day features are computed in UTC, as in the seasonal baseline, so they shift by an hour at daylight-saving changes.

### Reproduce

```bash
docker compose up -d --build          # the WebTRIS scheduler backfills the readings
docker compose run --rm train --evaluate-only
```

Recent WebTRIS data is published over time, so a later run will cover a different date range and give somewhat different numbers.
