# Collecting readings around the clock

Training needs weeks of unbroken history, and the live feed only keeps about 35 minutes. The
[Collect readings](../.github/workflows/collect-readings.yml) workflow stores new readings in a hosted
Postgres database every 15 minutes, so history keeps growing while your own computer is off. Forecasts,
the map and training still run locally.

## What it uses

| Part | Runs on | Use |
| --- | --- | --- |
| Collector | GitHub Actions | Standard runners are free for public repositories |
| Database | [Neon](https://neon.com) free plan (1 GB, 100 compute-hours a month) | About 9 MB a day, and around 65 compute-hours a month at the smallest compute size |
| Archive | GitHub release downloads | About 0.6 MB a day compressed (220 MB a year), kept for good |

Only measured readings are stored. Caltrans' estimates, which fill gaps on the map, are many times as
many rows and are never used for training.

Keep the repository public: a private one has a limited number of free minutes, and this workflow would
use them up.

## Setup

1. Create a project at [neon.com](https://neon.com): Postgres 17, region **AWS US West 2 (Oregon)**.
   Keep the compute size at 0.25 CU (both minimum and maximum), so that it stays within the free hours.
2. On the project dashboard click **Connect**, turn **Connection pooling** off and copy the connection
   string. It contains a password, so keep it out of the repository.
3. In the GitHub repository, open **Settings → Secrets and variables → Actions**. Add a **secret** named
   `READINGS_DATABASE_URL` with the connection string, and a **variable** named `COLLECT_READINGS` set to
   `true`.
4. Open **Actions → Collect readings → Run workflow** for the first run, which also creates the tables.
   After that it runs on its own. To stop it, set `COLLECT_READINGS` to anything else
   and cancel the current run.

Things to know:

- GitHub starts scheduled runs late and skips most of them, so each run collects for almost six hours and
  then starts the next one. After a failed run the schedule starts it again, which can take hours; to
  cover the gap right away, use **Run workflow**. Readings are lost only when nothing runs for more than
  about 35 minutes. Past days can be filled in from the PeMS Clearinghouse (see the
  [README](../README.md)).
- Only one run collects at a time. A start that comes meanwhile waits, newer starts replace the one
  waiting, and the replaced ones are listed as cancelled.
- Only the short job that starts the next run may start workflows. The collecting job can just read the
  repository.
- GitHub switches off scheduled workflows in a public repository after 60 days without activity. Turn it
  back on from the workflow's page under **Actions**.
- Readings are kept in the database for 75 days. Set the variable `RETAIN_READINGS_DAYS` to change that.
  Older days stay available in the archive below.

## Archive

The database only has room for a few months, so the
[Archive readings](../.github/workflows/archive-readings.yml) workflow saves each finished day as
`readings-YYYY-MM-DD.csv.gz` (UTC days) and attaches it to a release for its month, tagged
`readings-YYYY-MM`. It runs once a day, uses the same secret and `COLLECT_READINGS` variable, and needs no
setup of its own. A day it misses is saved on the next run, as long as that comes within the 75 days.

Each file is a CSV with a header row: `sensor_id`, `observed_at` (UTC), `flow_vph`, `speed_mph` and
`occupancy`, one row per station and 5-minute interval. Empty speed and occupancy mean the station did not
report them. Every release also holds `sensors.csv.gz`, the stations the readings refer to.

Download months and load them into the local database, from `services/ingest`:

```bash
gh release download readings-2026-12 --dir archive --clobber
```

```bash
.venv/bin/python -m ingest.archive restore archive/*.csv.gz --to "$DATABASE_URL"
```

Restoring only adds rows that are missing, so it can be run again, and it can be combined with
`ingest.copy_readings` below in either order.

## Moving readings between databases

`ingest.copy_readings` adds the readings one database has and the other is missing. It can be run again at
any time and never deletes or overwrites. From `services/ingest`, with the local stack running:

```bash
export READINGS_DATABASE_URL='the Neon connection string'
export DATABASE_URL='postgresql://traffic:traffic@localhost:5432/traffic'
```

Send history that was collected locally (once, after the first run of the workflow):

```bash
.venv/bin/python -m ingest.copy_readings --from "$DATABASE_URL" --to "$READINGS_DATABASE_URL"
```

Bring the collected history down before training:

```bash
.venv/bin/python -m ingest.copy_readings --from "$READINGS_DATABASE_URL" --to "$DATABASE_URL"
```

Then train, which prints the scores against both baselines:

```bash
docker compose run --rm train
```
