#!/usr/bin/env bash
# End-to-end check of the Docker Compose stack: migrations, ingestion, the model service and the API together.
# Uses the offline synthetic source, so it needs no network access to the real traffic feeds.
#
#   scripts/smoke-test.sh          # expects `docker compose up -d --build api` to have been run
#
# Requires curl and jq. API_URL defaults to http://localhost:4000.
set -euo pipefail

API_URL="${API_URL:-http://localhost:4000}"

step() { printf '\n==> %s\n' "$*"; }
fail() { echo "FAIL: $*" >&2; exit 1; }
api() { curl -fsS "$@"; }

step "Waiting for the API and its dependencies"
for _ in $(seq 1 60); do
  if [ "$(curl -s "$API_URL/health" | jq -r .status 2>/dev/null)" = "ok" ]; then break; fi
  sleep 2
done
api "$API_URL/health" | jq -e '.status == "ok"' >/dev/null || fail "API never became healthy: $(curl -s "$API_URL/health")"

step "Checking migrations were applied"
docker compose run --rm migrate status --exit-code

step "Ingesting two days of synthetic readings"
docker compose run --rm ingest --source synthetic --days 2

step "Sensors report their newest reading"
sensor=$(api "$API_URL/api/sensors" | jq -r '[.data[] | select(.source == "synthetic" and .latestReadingAt != null)][0].id')
[ -n "$sensor" ] && [ "$sensor" != "null" ] || fail "no synthetic sensor with readings"
echo "using $sensor"

step "Forecasting forward from the newest reading"
api -X POST -H 'content-type: application/json' -d '{"horizonsMinutes":[15,30,60]}' \
  "$API_URL/api/sensors/$sensor/forecast" | jq -e '.data.saved == 3' >/dev/null || fail "forecast did not save 3 points"

step "Backtesting the last day and scoring it"
api -X POST -H 'content-type: application/json' -d '{"hours":24,"horizonsMinutes":[15]}' \
  "$API_URL/api/sensors/$sensor/backfill" | jq -e '.data.saved > 0' >/dev/null || fail "backtest saved nothing"
api "$API_URL/api/sensors/$sensor/comparison?hours=24&horizon=15" |
  jq -e '.data.metrics.n > 50 and .data.metrics.mae != null' >/dev/null || fail "comparison has no scored points"

step "Cached prediction reads"
first=$(curl -fsS -o /dev/null -w '%header{x-cache}' "$API_URL/api/sensors/$sensor/predictions?horizon=15")
second=$(curl -fsS -o /dev/null -w '%header{x-cache}' "$API_URL/api/sensors/$sensor/predictions?horizon=15")
[ "$first $second" = "MISS HIT" ] || fail "expected MISS then HIT, got $first then $second"

step "Congestion levels for the map, now and forecast"
api "$API_URL/api/congestion?source=synthetic" |
  jq -e '.data.sensors | length > 0
    and all(.[]; .now.level | IN("free", "slow", "congested", "unknown"))
    and any(.[]; (.forecasts | length) == 3)' >/dev/null || fail "congestion map has no levels or forecasts"

step "Training XGBoost on the synthetic data and publishing it"
# Tiny settings so it runs in seconds; real training uses the defaults (see README).
docker compose run --rm train --sources synthetic --min-history-days 1 --folds 1 --fold-days 0.25
api "$API_URL/api/models" | jq -e '[.data[].name] | index("baseline") and index("persistence") and index("xgboost")' >/dev/null ||
  fail "trained model is not listed as active"
api "$API_URL/api/models" | jq -e '.data[] | select(.name == "xgboost") | .metrics.horizons["15"].xgboost.n > 0' >/dev/null ||
  fail "trained model has no walk-forward scores"

step "Backtesting the trained model through the API"
api -X POST -H 'content-type: application/json' -d '{"hours":24,"horizonsMinutes":[15],"model":"xgboost"}' \
  "$API_URL/api/sensors/$sensor/backfill" | jq -e '.data.saved > 0' >/dev/null || fail "XGBoost backtest saved nothing"
api "$API_URL/api/sensors/$sensor/comparison?hours=24&horizon=15&model=xgboost" |
  jq -e '.data.model == "xgboost" and .data.metrics.n > 50 and .data.metrics.mae != null' >/dev/null ||
  fail "XGBoost comparison has no scored points"

step "The ingestion run is audited and reported healthy"
api "$API_URL/api/ingestion-runs?source=synthetic&limit=1" |
  jq -e '.data[0].status == "succeeded" and .data[0].rowsInserted > 0 and (.data[0].rejectedReasons | length) > 0' >/dev/null ||
  fail "synthetic run missing from the audit log"
api "$API_URL/api/ingestion-runs/summary" |
  jq -e '.data[] | select(.source == "synthetic") | .health == "healthy" and .rowsRejected > 0' >/dev/null ||
  fail "synthetic feed not reported healthy"

echo
echo "Smoke test passed."
