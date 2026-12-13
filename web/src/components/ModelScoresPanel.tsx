import type { ModelSummary, Target } from "../api";
import { levelRows, modelLabel, scoreRows } from "../models";

const UNIT_TEXT: Record<Target, string> = { flow: "vehicles per hour", speed: "miles per hour" };
const MODELS = ["xgboost", "baseline", "persistence"];
const pct = (v: number | null | undefined) => (v === null || v === undefined ? "—" : `${v.toLocaleString("en-US", { maximumFractionDigits: 1 })}%`);

const day = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const fmt = (v: number | null) => (v === null ? "—" : v.toLocaleString("en-US", { maximumFractionDigits: 1 }));

/** Walk-forward scores of a trained model against both baselines, as recorded at training time. */
export function ModelScoresPanel({ model }: { model: ModelSummary }) {
  const wf = model.metrics;
  const rows = scoreRows(model);
  const levels = levelRows(model);
  if (!rows.length || !wf.folds?.length) return null;
  const from = day.format(new Date(wf.folds[0].test_from));
  const to = day.format(new Date(wf.folds[wf.folds.length - 1].test_to));

  return (
    <section className="panel" aria-labelledby="scores-heading">
      <h2 id="scores-heading">Model accuracy: {model.target === "speed" ? "speed" : "flow"}</h2>
      <p className="muted">
        Walk-forward test of {modelLabel(model.name)} on {wf.sensors ?? "all"} sensors: {wf.folds.length} test windows of{" "}
        {wf.fold_days} days, {from} to {to}. Each window&apos;s model was trained only on data from before that window, and
        every model is scored on the same forecasts.
      </p>
      <div className="table-scroll">
        <table className="scores">
          <thead>
            <tr>
              <th scope="col">Horizon</th>
              <th scope="col">{modelLabel(model.name)}</th>
              <th scope="col">{modelLabel("baseline")}</th>
              <th scope="col">{modelLabel("persistence")}</th>
              <th scope="col">vs. best baseline</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.horizon}>
                <th scope="row">{r.horizon} min</th>
                <td>
                  <strong>{fmt(r.xgboost)}</strong>
                </td>
                <td>{fmt(r.baseline)}</td>
                <td>{fmt(r.persistence)}</td>
                <td className={r.improvement !== null && r.improvement > 0 ? "better" : "worse"}>
                  {r.improvement === null ? "—" : `${r.improvement > 0 ? "−" : "+"}${Math.abs(r.improvement)}% MAE`}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted attribution">
        Mean absolute error in {UNIT_TEXT[model.target]}; lower is better. Version {model.version}.
      </p>
      {levels.length > 0 && (
        <>
          <h3 className="subheading">Congestion level</h3>
          <p className="muted">
            How often the forecast speed put the sensor at the right level (moving freely, slow or congested), and how many
            of the slowdowns (slow or congested) each model saw coming.
          </p>
          <div className="table-scroll">
            <table className="scores">
              <thead>
                <tr>
                  <th scope="col">Horizon</th>
                  {MODELS.map((m) => (
                    <th scope="col" key={m}>
                      {modelLabel(m)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {levels.map((r) => (
                  <tr key={r.horizon}>
                    <th scope="row">{r.horizon} min</th>
                    {MODELS.map((m) => (
                      <td key={m}>
                        {pct(r.scores[m]?.accuracy)} right
                        <span className="muted cell-note">{pct(r.scores[m]?.slowdown_recall)} of slowdowns</span>
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}
