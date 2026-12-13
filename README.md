# Traffic Flow Forecasting

**Short-term traffic flow forecasting for road sensors.**

Traffic on a motorway follows strong daily and weekly patterns, but the exact flow 15, 30 or 60 minutes from now still depends on what is happening right now. This platform collects real readings from road sensors (vehicles per hour and average speed), stores them, and forecasts near-future traffic flow for each sensor. A dashboard shows every sensor on a map and compares what the model predicted against what actually happened, with error metrics, so you can see how good the forecasts really are.

The main model is XGBoost, a gradient-boosted tree model trained on recent readings, daily and weekly patterns and calendar features. In a walk-forward test on three weeks of London data it had about 30% lower error than a seasonal average 15 minutes ahead and 14% lower 60 minutes ahead, and it beat both simple baselines at every horizon (see [Model results](#model-results)).

It runs on two kinds of real data:

- **Live:** 20 freeway stations across Minneapolis–St Paul (I-94, I-35W, I-35E, I-494), from the Minnesota DOT detector feed, which updates every 30 seconds. The platform stores a reading every 5 minutes and forecasts the next hour as each one arrives, then scores those forecasts once the real traffic catches up.
- **Historical:** 12 loop-detector sites on six motorways around London (M1, M3, M4, M11, M23, M40), from National Highways, used for long training history and backtesting.

The project is built as a set of small services rather than a single script, so each part — ingestion, storage, model serving, API and UI — can be developed, tested and scaled on its own.

## How it works

1. **Ingest.** A live poller fetches the Minnesota DOT feed every 20 seconds, rolls the 30-second samples up into one 5-minute reading per station, and writes each interval as soon as it closes. Intervals with too few samples (after a restart or a feed outage) are dropped rather than stored, and half-written downloads are retried. Separately, a scheduled worker pulls new 15-minute WebTRIS readings every 6 hours, validates every row (missing values, impossible speeds, negative flow, duplicates, unknown sensors), and bulk-loads the clean rows into PostgreSQL. Runs are incremental — each one starts just before the newest stored reading. Every run, and every 5-minute flush of the live poller, is recorded in an audit table with how many rows were inserted and rejected, and why.
2. **Train.** A training job turns every stored reading into examples (features describing what was known at a moment, and the flow that followed 15, 30 or 60 minutes later), trains XGBoost, and scores it walk-forward against two baselines. It saves the model as a versioned artifact and records its scores in the database. The model service loads the new version without a restart.
3. **Forecast.** A forecast worker checks for new live readings every minute and forecasts each sensor once per new reading with every model (XGBoost, a seasonal average and last value), so their live accuracy can be compared. Forecasts can also be requested on demand. Either way, the API gathers the sensor's last four weeks of history and sends it to the model service, which returns predictions for each horizon.
4. **Store and serve.** Predictions are saved with the model version that produced them, so results stay traceable when models change. Recent predictions are cached in Redis and the cache is cleared whenever a new forecast is written.
5. **Evaluate.** A backtest replays a model over a past window, forecasting at every 15-minute step using only data from before that step, and stores those predictions. The dashboard then reports MAE, RMSE and MAPE on actual vs. predicted flow for the chosen model, and shows the walk-forward scores from training.
6. **Monitor.** The API reads the ingestion audit table and reports each feed as healthy, stale (it has missed three expected runs in a row) or failing (its last run failed), with row counts and rejection reasons. The dashboard shows this in a Data feeds panel.

Every time window is anchored at each sensor's newest reading ("as of" time) rather than the clock. For live sensors that is a few minutes ago; for WebTRIS, which is published months late, it is the end of the published data. The same code serves both.

## Architecture

```
                ┌──────────────┐
 MnDOT feed  →  │ ingest-live  │──┐
  (every 20 s)  │ (Python)     │  │
                └──────────────┘  │ COPY
                ┌──────────────┐  │
  WebTRIS API → │ ingest       │──┤
   (every 6 h)  │ (Python)     │  ▼
                └──────────────┘   ┌────────────┐
┌───────────┐   ┌──────────────┐   │ PostgreSQL │◀──┐
│ web       │──▶│ api          │──▶│            │   │
│ React +   │   │ Express + TS │   └────────────┘   │
│ Leaflet   │   │              │──▶ Redis (cache)   │
└───────────┘   └──────┬───────┘                    │
                       │ POST /predict     ┌────────┴─────────┐
                       ▼                   │ forecast-        │
                ┌──────────────┐◀──────────│ scheduler (TS)   │
                │ ml           │           │ every minute     │
                │ (FastAPI)    │           └──────────────────┘
                └──────────────┘  XGBoost, seasonal average, last value
                       ▲
                       │ newest model artifact (models volume)
                ┌──────┴───────┐
                │ train (job)  │◀── readings from PostgreSQL
                └──────────────┘
```

Before anything else starts, a one-shot `migrate` service applies any pending schema migrations from `db/migrations` with dbmate.

## Tech stack

| Layer | Technologies |
| --- | --- |
| API | Node.js 24, Express 5, TypeScript, zod, node-postgres, ioredis |
| Model service | Python 3.12, FastAPI, pydantic, XGBoost, NumPy |
| Ingestion | Python 3.12, psycopg 3 (COPY bulk loading) |
| Database | PostgreSQL 17, dbmate (versioned migrations) |
| Cache | Redis 7 |
| Frontend | React 19, Vite, Recharts, Leaflet (react-leaflet) |
| Testing | Vitest, Supertest, pytest, an end-to-end smoke test against the running stack |
| Infrastructure | Docker, Docker Compose, GitHub Actions CI |

## Features

- REST API with request validation, structured errors and a `/health` endpoint that reports Postgres, Redis and the model service separately
- Forecast orchestration: history lookup → model service → bulk upsert of predictions → cache invalidation
- Redis-cached prediction reads (`x-cache: HIT/MISS` header)
- XGBoost forecaster trained on recent flow, rolling means, same-time-yesterday and last-week values, seasonal averages and calendar features. Flows are scaled per sensor, so one model covers every sensor, including new ones.
- One feature-building function shared by training, backtests and live forecasts, with tests that no feature can see data from after the forecast time
- Walk-forward evaluation against two baselines, a seasonal average (same weekday and time of day) and last value, scored on the same forecasts; results are stored with each model version
- Model registry with a pluggable `Forecaster` interface that picks up newly trained model versions without a restart
- Backtest backfill that replays any model over up to two weeks of history with no look-ahead leakage
- Live ingestion from a 30-second public feed: rolls samples up into 5-minute readings, drops incomplete intervals, retries half-written files and survives feed or database outages
- Scheduled forecasting worker that forecasts each live sensor once per new reading and skips sensors whose feed has gone quiet
- Ingestion pipeline with pluggable data sources, retries with backoff, incremental runs, per-reason rejection counts, idempotent re-runs and an audit table of every run
- Database schema for sensors, readings, model versions, predictions and ingestion runs, with constraints that reject physically impossible values
- Versioned schema migrations with dbmate, applied automatically on startup and checked in CI by applying, rolling back and re-applying every migration
- Feed health monitoring: an audit log of every ingestion run with per-reason rejection counts, summarized per feed as healthy, stale or failing
- Dashboard with live and historical regions, auto-refresh for live data, a sensor map, actual-vs-predicted chart in each sensor's local time, model, horizon and time-window controls, live error metrics, a model accuracy table and a data feed status panel (light and dark mode). It warns when a chart window overlaps the model's training data, because those scores are in-sample.
- Unit tests for every service and the dashboard, integration tests against a real PostgreSQL, and an end-to-end smoke test of the whole Docker stack, all run in CI

## Project structure

```
db/migrations/      Versioned PostgreSQL migrations (dbmate)
services/api/       Express + TypeScript REST API
services/ml/        FastAPI model service, features, models, training, backtesting
services/ingest/    Data sources, validation, bulk loading
web/                React dashboard
scripts/            End-to-end smoke test
.github/workflows/  CI
docker-compose.yml  Local stack
```

## Getting started

Requires Docker and Node.js 24.

Start Postgres, Redis, the model service, the API, the live poller, the forecast worker and the WebTRIS scheduler. Database migrations run first, automatically:

```bash
docker compose up -d --build
```

Live readings start arriving within 5 to 10 minutes, and forecasts follow straight away. The live feed has no public history, so live history builds up from the moment the poller starts. Meanwhile, the WebTRIS scheduler's first run backfills about three months of London readings (around 100,000 rows), which takes a few minutes. Follow them with:

```bash
docker compose logs -f ingest-live forecast-scheduler ingest-scheduler
```

Start the dashboard:

```bash
cd web && npm install && npm run dev
```

Once the WebTRIS backfill has finished, train XGBoost. It prints the walk-forward scores, then publishes the model, which takes under a minute:

```bash
docker compose run --rm train
```

Add `--evaluate-only` to print the scores without publishing, or see `--help` for the sources, horizons and test windows. A sensor needs a week of history before it is used for training, so the live Minnesota sensors join after their first week; retrain to include them.

Open http://localhost:5173, choose a region, pick a sensor on the map and a model, click **Backtest window** to score that model over the period, or **Forecast next hour** to forecast forward from the newest reading. The **Model accuracy** panel shows the walk-forward scores and the **Data feeds** panel shows whether each feed is running.

To run a one-off ingestion instead of waiting for the scheduler:

```bash
docker compose run --rm ingest --source webtris --incremental
```

## Data sources

| Source | Description |
| --- | --- |
| `mndot` (live) | [Minnesota DOT](https://www.dot.state.mn.us/) freeway detectors in the Twin Cities, published as public XML snapshots every 30 seconds. No API key required. Station flow is published per lane and stored as the total across lanes. Run with `python -m ingest.live`. |
| `webtris` (default) | [National Highways WebTRIS](https://webtris.nationalhighways.co.uk/api/swagger/ui/index): 15-minute traffic counts and average speeds from motorway loop detectors in England. No API key required. Data is published several months after it is recorded. Contains public sector information licensed under the Open Government Licence v3.0. |
| `synthetic` | Generated rush-hour patterns for five Los Angeles freeway locations, with injected sensor faults. For offline development and tests only. |

New sources plug in by implementing the `Source` interface in `services/ingest/ingest/sources/`.

Schema changes go in a new numbered file in `db/migrations/`; see [db/README.md](db/README.md).

## Model results

Walk-forward test on 12 London motorway sensors (WebTRIS, 15-minute data, April 8 to June 29, 2026), measured on December 7, 2026. The last three weeks were split into three one-week test windows. For each window, a model was trained only on examples whose actual flow was known before the window started, and then scored on every forecast made from inside it. All three models were scored on the same 71,610 forecasts.

| Horizon | XGBoost MAE | Seasonal average MAE | Last value MAE | XGBoost vs. better baseline |
| --- | --- | --- | --- | --- |
| 15 min | **107.6** | 154.2 | 135.1 | 20% lower |
| 30 min | **119.0** | 154.2 | 189.8 | 23% lower |
| 60 min | **132.3** | 154.5 | 293.7 | 14% lower |

MAE is in vehicles per hour. XGBoost also has the lowest RMSE at every horizon, and it won in each of the three test weeks. Full results, including RMSE, MAPE, per-week scores and caveats, are in [docs/RESULTS.md](docs/RESULTS.md).

## API

| Method | Path | Description |
| --- | --- | --- |
| GET | `/health` | Status of Postgres, Redis and the model service |
| GET | `/api/sensors` | All sensors, each with `latestReadingAt` |
| GET | `/api/sensors/:id` | One sensor |
| GET | `/api/sensors/:id/readings?hours=24` | Readings in the last `hours` before the newest reading, oldest first |
| GET | `/api/sensors/:id/predictions?hours=24&horizon=15&model=xgboost` | One model's predictions after the newest reading (cached) |
| GET | `/api/sensors/:id/comparison?hours=24&horizon=15&model=xgboost` | One model's actual vs. predicted series with MAE, RMSE and MAPE |
| POST | `/api/sensors/:id/forecast` | Forecast forward from the newest reading. Body: `{ "model": "xgboost", "horizonsMinutes": [15, 30, 60] }` |
| POST | `/api/sensors/:id/backfill` | Backtest over past data. Body: `{ "model": "xgboost", "hours": 168, "horizonsMinutes": [15, 30, 60], "stepMinutes": 15 }` |
| GET | `/api/models` | The active version of each model, with the walk-forward scores recorded when it was trained |
| GET | `/api/ingestion-runs?source=mndot&limit=50` | Ingestion audit log, newest first, with rejection reasons |
| GET | `/api/ingestion-runs/summary?hours=24` | Each feed's health (`healthy`, `stale` or `failing`), last run, newest reading and totals for the window |

Models are `xgboost`, `baseline` (seasonal average) and `persistence` (last value); `model` defaults to `baseline`. Responses that depend on time include an `asOf` field with the sensor's newest reading. A feed counts as stale after missing three expected runs; the expected interval per source comes from `FEED_SCHEDULES` (default `mndot=5,webtris=360`, in minutes). The forecast worker's models come from `FORECAST_MODELS` (default in Docker Compose: `baseline,persistence,xgboost`); models without a trained version yet are skipped. The model service also exposes `GET /health`, `GET /models`, `POST /predict` and `POST /predict/backfill` on port 8000.

## Running tests

API:

```bash
cd services/api && npm install && npm test
```

Model service:

```bash
cd services/ml && python3 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt && .venv/bin/pytest
```

On macOS, XGBoost needs the OpenMP runtime (`brew install libomp`); without it the XGBoost tests are skipped and the rest still run. CI runs all of them on Linux.

Ingestion:

```bash
cd services/ingest && python3 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt && .venv/bin/pytest
```

Dashboard:

```bash
cd web && npm install && npm test
```

Integration tests for the API and ingestion run against a real PostgreSQL when `TEST_DATABASE_URL` is set, and are skipped otherwise. They drop and recreate the `public` schema, so point them at a throwaway database:

```bash
docker run -d --name traffic-testdb -e POSTGRES_USER=test -e POSTGRES_PASSWORD=test -e POSTGRES_DB=test -p 15433:5432 postgres:17
```

```bash
export TEST_DATABASE_URL=postgresql://test:test@localhost:15433/test
```

End-to-end smoke test (starts the API and its dependencies, ingests synthetic data, then checks forecasting, backtesting, caching, training and publishing XGBoost, backtesting it through the API, and the ingestion audit; needs `curl` and `jq`):

```bash
docker compose up -d --build api && scripts/smoke-test.sh
```

CI runs the API, model service, ingestion and dashboard tests (the integration tests against a PostgreSQL service container), applies, rolls back and re-applies every migration, builds every Docker image, and runs the smoke test against the full stack, on every push to `main` and every pull request.
