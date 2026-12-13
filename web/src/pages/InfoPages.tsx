import type { FeedStatus, ModelSummary } from "../api";
import { FeedStatusPanel } from "../components/FeedStatusPanel";
import { ModelScoresPanel } from "../components/ModelScoresPanel";
import { modelLabel } from "../models";
import { href } from "../router";

const REPO_URL = "https://github.com/colby-okazaki/traffic-flow-forecasting";

export function AccuracyPage({ models, mapModel }: { models: ModelSummary[]; mapModel: string }) {
  const scored = (["speed", "flow"] as const)
    .map((target) => models.find((m) => m.target === target && m.metrics.horizons))
    .filter((m): m is ModelSummary => Boolean(m));

  return (
    <main className="page container">
      <section className="page-head">
        <div>
          <p className="eyebrow">Methodology</p>
          <h1>Forecast accuracy</h1>
          <p className="lede">
            Every forecast is kept and compared with what the detector later measured. The learned model is tested on weeks it
            never saw, against two simple baselines.
          </p>
        </div>
      </section>

      <div className="callout">
        The map&apos;s forecasts currently come from the <strong>{modelLabel(mapModel)}</strong> model.
        {mapModel === "baseline" &&
          " The learned XGBoost model is trained once four weeks of readings have been collected; its test scores will appear below."}
      </div>

      {scored.length ? (
        scored.map((m) => <ModelScoresPanel key={m.target} model={m} />)
      ) : (
        <section className="card">
          <h2>Walk-forward test</h2>
          <p className="prose" style={{ marginTop: 8 }}>
            No learned model has been trained yet, so there are no test scores to show. Each detector&apos;s page already scores
            the forecasts made so far against what was measured, under <em>How accurate it has been here</em>.
          </p>
        </section>
      )}

      <section className="card">
        <h2>The models</h2>
        <div className="feature-grid" style={{ marginTop: 16 }}>
          <div className="feature">
            <h3>Seasonal average</h3>
            <p>
              The average for the same weekday and 15-minute slot over the last four weeks. Rush hour is predictable, so this is
              a strong baseline.
            </p>
          </div>
          <div className="feature">
            <h3>Last value</h3>
            <p>
              Assumes traffic stays as it is now. Hard to beat a few minutes ahead, and poor an hour out, when conditions have
              had time to change.
            </p>
          </div>
          <div className="feature">
            <h3>XGBoost</h3>
            <p>
              Gradient-boosted trees over recent readings, trends and the seasonal pattern, scaled per detector so one model
              serves quiet and busy roads alike.
            </p>
          </div>
        </div>
      </section>

      <div className="two-col">
        <section className="card">
          <h2>How models are tested</h2>
          <ol className="steps" style={{ marginTop: 16 }}>
            <li>
              <div>
                <h3>Split by time</h3>
                <p>The last weeks of data are cut into test windows. Nothing from a window or after it is used to train for it.</p>
              </div>
            </li>
            <li>
              <div>
                <h3>Train, then forecast</h3>
                <p>For each window, a model is trained only on earlier data and forecasts 15, 30 and 60 minutes ahead.</p>
              </div>
            </li>
            <li>
              <div>
                <h3>Score on the same forecasts</h3>
                <p>Every model is scored on exactly the same moments, so the comparison is fair.</p>
              </div>
            </li>
          </ol>
        </section>
        <section className="card">
          <h2>Reading the numbers</h2>
          <dl className="def-list" style={{ marginTop: 16 }}>
            <dt>MAE</dt>
            <dd>Mean absolute error: how far off a forecast is on average, in mph or vehicles per hour. Lower is better.</dd>
            <dt>RMSE</dt>
            <dd>Root mean square error: like MAE, but large misses count for more.</dd>
            <dt>MAPE</dt>
            <dd>Mean absolute percentage error: the miss as a share of the measured value.</dd>
            <dt>Congestion level</dt>
            <dd>
              Whether the forecast put the road at the right level (moving freely, slow or congested), and how many slowdowns it
              saw coming.
            </dd>
          </dl>
        </section>
      </div>
    </main>
  );
}

export function AboutPage({ feeds, feedHours, now }: { feeds: FeedStatus[] | null; feedHours: number; now: number }) {
  return (
    <main className="page container">
      <section className="page-head">
        <div>
          <p className="eyebrow">About</p>
          <h1>How it works</h1>
          <p className="lede">
            Traffic Flow Forecasting shows how fast Los Angeles freeways are moving, and where they are heading, from the same
            detectors Caltrans uses to manage them.
          </p>
        </div>
      </section>

      <div className="two-col">
        <section className="card">
          <h2>From the road to the map</h2>
          <ol className="steps" style={{ marginTop: 16 }}>
            <li>
              <div>
                <h3>Detectors measure</h3>
                <p>
                  Loop detectors in the pavement count vehicles and measure speed across all lanes. Caltrans publishes the
                  readings for District 7 every 5 minutes.
                </p>
              </div>
            </li>
            <li>
              <div>
                <h3>Readings are checked</h3>
                <p>
                  Each 5-minute file is validated: impossible speeds, incomplete intervals and readings Caltrans filled in
                  rather than measured are set aside, and every rejection is logged.
                </p>
              </div>
            </li>
            <li>
              <div>
                <h3>Forecasts are made</h3>
                <p>
                  Each new reading gets a forecast 15, 30 and 60 minutes ahead. All of them are stored, so each can be scored
                  once its time comes.
                </p>
              </div>
            </li>
            <li>
              <div>
                <h3>The map is drawn</h3>
                <p>
                  Each stretch is coloured by its speed against free flow, the speed traffic normally reaches there when the
                  road is clear, and drawn along the freeway&apos;s real shape.
                </p>
              </div>
            </li>
          </ol>
        </section>

        <section className="card">
          <h2>Data and credits</h2>
          <dl className="def-list" style={{ marginTop: 16 }}>
            <dt>Traffic</dt>
            <dd>
              <a href="https://pems.dot.ca.gov" target="_blank" rel="noreferrer">
                Caltrans Performance Measurement System (PeMS)
              </a>
              , District 7. Where a detector is not reporting, the map uses the nearest measuring detectors within 2 miles on
              the same road, and beyond that Caltrans&apos; own estimate, marked{" "}
              <span className="est-tag">est.</span>; charts and forecasts use only measured readings.
            </dd>
            <dt>Road shapes</dt>
            <dd>
              ©{" "}
              <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">
                OpenStreetMap
              </a>{" "}
              contributors, routed with OSRM.
            </dd>
            <dt>Basemaps</dt>
            <dd>Esri World Topographic and World Imagery.</dd>
            <dt>Times</dt>
            <dd>Pacific time, where the roads are.</dd>
          </dl>
          <p className="prose" style={{ marginTop: 16 }}>
            This is an independent project, not affiliated with or endorsed by Caltrans. Speeds can be minutes old and forecasts
            can be wrong: don&apos;t use the site while driving. The{" "}
            <a href={REPO_URL} target="_blank" rel="noreferrer">
              source code
            </a>{" "}
            is public.
          </p>
        </section>
      </div>

      {feeds ? (
        <FeedStatusPanel feeds={feeds} hours={feedHours} now={now} />
      ) : (
        <section className="card">
          <h2>Data feeds</h2>
          <p className="muted">Feed status is unavailable right now.</p>
        </section>
      )}

      <p className="muted">
        Want the numbers behind the forecasts? See <a href={href({ page: "accuracy" })}>forecast accuracy</a>.
      </p>
    </main>
  );
}
