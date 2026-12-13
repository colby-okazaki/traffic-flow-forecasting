# Traffic Flow Forecasting

**Short-term speed, flow and congestion forecasting for Los Angeles freeways.**

Traffic on LA freeways follows strong daily and weekly patterns, but how fast the 405 is moving 15, 30 or 60 minutes from now still depends on what is happening right now. This platform collects live readings from every Caltrans detector station on the mainline of every freeway in Los Angeles County (vehicles per hour and average speed), stores them, and forecasts both flow and average speed for each station. A dashboard draws every freeway as a green, yellow or red traffic line that follows the road, with a time slider that goes back over the stored history and ahead to the model's forecasts and the typical traffic for any time in the next week. For each station it charts what the models forecast next to what actually happened, with error metrics, so you can see how good the forecasts really are.

The data comes from the [Caltrans Performance Measurement System (PeMS)](https://pems.dot.ca.gov/) public feed for District 7: about 1,800 mainline stations on 21 freeways, published every 5 minutes. At any moment most of them are Caltrans estimates for detectors that are down. Only stations that measured the traffic (about 225 at a time) are stored as readings and used by the models; the estimates are kept separately and used only to fill in the map between them. The feed keeps only the last ~35 minutes and has no public archive, so history builds up from the moment the poller starts.

Forecasting models are compared on equal terms: a seasonal average (same weekday and time of day), last value, and XGBoost, a gradient-boosted tree model trained on recent readings, daily and weekly patterns and calendar features. Accuracy on LA data will be reported once there are enough weeks of history to test on (see [Model results](#model-results)).

The project is built as a set of small services rather than a single script, so each part (ingestion, storage, model serving, API and UI) can be developed, tested and scaled on its own.

## How it works

1. **Ingest.** A live poller lists the PeMS District 7 feed every minute and downloads every 5-minute file it has not stored yet, so an outage shorter than ~35 minutes loses nothing. Stations that measured at least 75% of their lanes become readings; Caltrans' estimates for the rest go to a separate table, for the map only. It validates every row (missing values, impossible speeds, negative flow, duplicates, unknown sensors) and bulk-loads the clean rows into PostgreSQL. It also keeps a copy of every file it downloads, so the database can be rebuilt. Each file is recorded in an audit table with how many rows were inserted and rejected, and why.
2. **Train.** A training job turns every stored reading into examples (features describing what was known at a moment, and the flow or speed that followed 15, 30 or 60 minutes later), trains one XGBoost model for flow and one for speed, and scores each walk-forward against two baselines. It saves the model as a versioned artifact and records its scores in the database. The model service loads the new version without a restart.
3. **Forecast.** A forecast worker checks for new live readings every minute and forecasts flow and speed for each sensor once per new reading with every model (XGBoost, a seasonal average and last value), so their live accuracy can be compared. Forecasts can also be requested on demand. Either way, the API gathers the sensor's last four weeks of history and sends it to the model service, which returns predictions for each horizon.
4. **Store and serve.** Predictions are saved with the model version that produced them, so results stay traceable when models change. Recent predictions are cached in Redis and the cache is cleared whenever a new forecast is written.
5. **Map congestion.** Each station's speed is compared with its free-flow speed, the 85th percentile of its speeds over the last four weeks (or 65 mph until it has three days of history, because over a few hours the percentile is just the current speed): 85% or more is moving freely (green), 50% to 85% is slow (yellow), below 50% is congested (red). Each freeway is drawn along its real shape between neighbouring stations, coloured by the nearest station with data. A station that is not measuring takes its speed from measuring stations within 2 miles on the same road and direction; only where there are none does the map use Caltrans' estimate, drawn fainter. The time slider picks what the map shows: the newest readings, what was measured at a past time, the speed model's forecast 15, 30 or 60 minutes ahead, or further ahead the typical speed at that weekday and time of day over the last four weeks.
6. **Evaluate.** A backtest replays a model over a past window, forecasting at every 15-minute step using only data from before that step, and stores those predictions. The dashboard then reports MAE, RMSE and MAPE on actual vs. predicted flow or speed for the chosen model, and shows the walk-forward scores from training, including how often each speed model called the congestion level right.
7. **Monitor.** The API reads the ingestion audit table and reports each feed as healthy, stale (it has missed three expected runs in a row) or failing (its last run failed), with row counts and rejection reasons. The dashboard shows this in a Data feeds panel.

Every time window is anchored at each sensor's newest reading ("as of" time) rather than the clock, so the same code serves live data and saved or synthetic data.

## Architecture

```
                ┌──────────────┐
 Caltrans PeMS  │ ingest-live  │
 District 7  →  │ (Python)     │──┐ COPY
 (every 5 min)  └──────────────┘  ▼
┌───────────┐   ┌──────────────┐   ┌────────────┐
│ web       │──▶│ api          │──▶│ PostgreSQL │◀──┐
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
                       │ newest model artifacts (models volume)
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
- Flow and speed forecasting with the same models, each with its own versions, predictions and scores
- Traffic map: every freeway drawn along its real shape and coloured by how speed compares with free-flow speed, both directions side by side when zoomed in, with a hover card per stretch (road, direction, place, speed, free flow, flow, lanes, and whether it was measured, forecast, typical or a Caltrans estimate)
- Time slider over the map: back over the stored history, ahead to the model's 15, 30 and 60 minute forecasts, and up to a week ahead with typical traffic for that weekday and time of day
- Network summary with stations per level and the slowest stretches, which open the station's chart
- XGBoost forecaster trained on recent values, rolling means, same-time-yesterday and last-week values, seasonal averages and calendar features. Values are scaled per sensor, so one model covers every sensor, including new ones.
- One feature-building function shared by training, backtests and live forecasts, with tests that no feature can see data from after the forecast time
- Walk-forward evaluation against two baselines, a seasonal average (same weekday and time of day) and last value, scored on the same forecasts, plus congestion level accuracy and slowdown recall and precision for speed; results are stored with each model version
- Model registry with a pluggable `Forecaster` interface that picks up newly trained model versions without a restart
- Backtest backfill that replays any model over up to two weeks of history with no look-ahead leakage
- Live ingestion from the Caltrans PeMS feed: downloads every new 5-minute file, catches up after short outages, keeps Caltrans estimates apart from measurements, retries half-written files, keeps raw copies and survives feed or database outages
- Scheduled forecasting worker that forecasts each live sensor once per new reading, reads each sensor's history once for every model and target, and skips sensors whose feed has gone quiet
- Ingestion pipeline with pluggable data sources, retries with backoff, incremental runs, per-reason rejection counts, idempotent re-runs and an audit table of every run
- Database schema for sensors, readings, model versions, predictions and ingestion runs, with constraints that reject physically impossible values
- Versioned schema migrations with dbmate, applied automatically on startup and checked in CI by applying, rolling back and re-applying every migration
- Feed health monitoring: an audit log of every ingestion run with per-reason rejection counts, summarized per feed as healthy, stale or failing
- Dashboard with auto-refresh for live data, the traffic map, a forecast chart in Pacific time (measured speed, what the model forecast for each past time, the newest forecast after "now", and the typical outlook), measure (speed or flow), model, horizon and time-window controls, live error metrics, a model accuracy table and a data feed status panel (light and dark mode). It warns when a chart window overlaps the model's training data, because those scores are in-sample.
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

Start Postgres, Redis, the model service, the API, the live poller and the forecast worker. Database migrations run first, automatically:

```bash
docker compose up -d --build
```

The first readings arrive within a minute (the poller stores the ~35 minutes the feed still has), and forecasts follow straight away. Follow them with:

```bash
docker compose logs -f ingest-live forecast-scheduler
```

Start the dashboard:

```bash
cd web && npm install && npm run dev
```

Open http://localhost:5173. The home page shows conditions across the network, the traffic map and the slowest stretches; hover over a freeway for details, and switch between the Terrain and Satellite maps in its corner. Use the buttons or slider above the map to look back (**−1 h**) or ahead (**+15 min**, **+1 h**, **Tomorrow**), or pick a time in the **Network outlook**. Click a stretch, or search for a freeway or exit (press `/`), to open that detector's page: its current speed, a forecast for the next six hours, a chart of measured speed against what was forecast for each time beforehand, and how accurate the forecasts have been there. **Accuracy** explains the models and how they are tested, and **About** shows whether the data feed is running. With the model service running, a detector page also has developer tools to forecast or backtest on request.

A sensor needs a week of history before it is used for training, and the walk-forward test needs three more weeks to test on. Once the poller has been running for about four weeks, train XGBoost. It prints the walk-forward scores for flow and speed, then publishes both models:

```bash
docker compose run --rm train
```

Add `--evaluate-only` to print the scores without publishing, or see `--help` for the targets, horizons and test windows.

The poller keeps every file it downloads in `data/raw/pems/d7`. To rebuild the database from those files (after `docker compose down -v`, for example):

```bash
docker compose run --rm ingest-live --load-dir /data/pems --once
```

To keep collecting while your computer is off, a scheduled GitHub Actions job can store readings in a free hosted database, and one command copies them down for training. See [docs/COLLECTING.md](docs/COLLECTING.md).

The map draws each freeway along its real shape, from `web/public/roads/pems.json`. That file is built once from the station list by routing between neighbouring stations over OpenStreetMap roads with the public OSRM server (about two minutes; rebuild it when stations change):

```bash
cd services/ingest && .venv/bin/python -m ingest.road_geometry --out ../../web/public/roads/pems.json
```

To try the dashboard without waiting for live history, load two weeks of synthetic data:

```bash
docker compose run --rm ingest --source synthetic --days 14
```

The live feed keeps only about 35 minutes, so to start with real history, download District 7
"Station 5-Minute" files from the [PeMS Clearinghouse](https://pems.dot.ca.gov/?dnode=Clearinghouse)
(free account, one file per day) and load them:

```bash
cd services/ingest && .venv/bin/python -m ingest.clearinghouse ~/Downloads/d07_text_station_5min_*.txt.gz
```

## Data sources

| Source | Description |
| --- | --- |
| `pems` (live) | [Caltrans PeMS](https://pems.dot.ca.gov/) District 7: mainline detector stations on every freeway in Los Angeles County, from the public 5-minute feed and station list. No API key required. Counts are published per 5 minutes and stored as vehicles per hour across all lanes. Run with `python -m ingest.live`. |
| `synthetic` | Generated rush-hour patterns for five Los Angeles freeway locations, with injected sensor faults. For offline development and tests only. |

Road shapes are © OpenStreetMap contributors (ODbL), routed with [OSRM](https://project-osrm.org/). The Terrain and Satellite basemaps are Esri's World Topographic Map and World Imagery tiles.

New sources plug in by implementing the `Source` interface in `services/ingest/ingest/sources/`.

Schema changes go in a new numbered file in `db/migrations/`; see [db/README.md](db/README.md).

## Model results

None yet for Los Angeles. History starts when the poller does (older days have to be downloaded by hand), and a fair walk-forward test needs about four weeks of it. [docs/RESULTS.md](docs/RESULTS.md) describes the evaluation and will hold the measured results, with their date, once that data exists.

## API

| Method | Path | Description |
| --- | --- | --- |
| GET | `/health` | Status of Postgres, Redis and the model service |
| GET | `/api/sensors` | All sensors, each with `latestReadingAt` |
| GET | `/api/sensors/:id` | One sensor |
| GET | `/api/sensors/:id/readings?hours=24` | Readings in the last `hours` before the newest reading, oldest first |
| GET | `/api/sensors/:id/predictions?hours=24&horizon=15&model=xgboost&target=speed` | One model's predictions after the newest reading (cached) |
| GET | `/api/sensors/:id/comparison?hours=24&horizon=15&model=xgboost&target=speed` | One model's actual vs. predicted series with MAE, RMSE and MAPE, and `upcoming`: the newest forecast run, every horizon |
| GET | `/api/sensors/:id/outlook?target=speed&pastHours=24&hours=24` | Typical values in 15-minute steps around the newest reading: the mean at the same weekday and time of day over the last four weeks (any day when that weekday has none) |
| POST | `/api/sensors/:id/forecast` | Forecast forward from the newest reading. Body: `{ "model": "xgboost", "target": "speed", "horizonsMinutes": [15, 30, 60] }` |
| POST | `/api/sensors/:id/backfill` | Backtest over past data. Body: `{ "model": "xgboost", "target": "speed", "hours": 168, "horizonsMinutes": [15, 30, 60], "stepMinutes": 15 }` |
| GET | `/api/congestion?source=pems&model=baseline` | Every station's speed, free-flow speed and congestion level now and 15, 30 and 60 minutes ahead (cached) |
| GET | `/api/traffic?source=pems&model=baseline&at=2026-12-07T20:00:00Z` | Every station's speed and congestion level at one time, for the map. `mode` says what it is: `live` (newest readings), `history` (measured at a past time), `forecast` (the speed model, 15, 30 or 60 minutes after the newest reading) or `typical` (any other time up to a week ahead). Stations that were not measuring take their speed from measuring stations within 2 miles on the same road and direction (`inferred: true`); where there are none, live and past times use Caltrans' estimate (`estimated: true`). `at` may be up to 28 days back |
| GET | `/api/models` | The active version of each model for each target, with the walk-forward scores recorded when it was trained |
| GET | `/api/ingestion-runs?source=pems&limit=50` | Ingestion audit log, newest first, with rejection reasons |
| GET | `/api/ingestion-runs/summary?hours=24` | Each feed's health (`healthy`, `stale` or `failing`), last run, newest reading and totals for the window |

Models are `xgboost`, `baseline` (seasonal average) and `persistence` (last value); `model` defaults to `baseline`. Targets are `flow` (vehicles per hour, the default) and `speed` (mph). Responses that depend on time include an `asOf` field with the sensor's newest reading. A feed counts as stale after missing three expected runs; the expected interval per source comes from `FEED_SCHEDULES` (default `pems=5`, in minutes). The forecast worker's models and targets come from `FORECAST_MODELS` (default in Docker Compose: `baseline,persistence,xgboost`) and `FORECAST_TARGETS` (default `flow,speed`); models without a trained version yet are skipped. The model service also exposes `GET /health`, `GET /models`, `POST /predict` and `POST /predict/backfill` on port 8000.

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

End-to-end smoke test (starts the API and its dependencies, ingests synthetic data, then checks forecasting, backtesting, caching, congestion levels, training and publishing XGBoost, backtesting it through the API, and the ingestion audit; needs `curl` and `jq`; it does not use the live feed):

```bash
docker compose up -d --build api && scripts/smoke-test.sh
```

CI runs the API, model service, ingestion and dashboard tests (the integration tests against a PostgreSQL service container), applies, rolls back and re-applies every migration, builds every Docker image, and runs the smoke test against the full stack, on every push to `main` and every pull request.
