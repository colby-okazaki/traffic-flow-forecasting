import type { ModelSummary } from "../api";
import { modelLabel, scoreRows } from "../models";

const day = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const fmt = (v: number | null) => (v === null ? "—" : v.toLocaleString("en-US", { maximumFractionDigits: 1 }));

/** Walk-forward scores of a trained model against both baselines, as recorded at training time. */
export function ModelScoresPanel({ model }: { model: ModelSummary }) {
  const wf = model.metrics;
  const rows = scoreRows(model);
  if (!rows.length || !wf.folds?.length) return null;
  const from = day.format(new Date(wf.folds[0].test_from));
  const to = day.format(new Date(wf.folds[wf.folds.length - 1].test_to));

  return (
    <section className="panel" aria-labelledby="scores-heading">
      <h2 id="scores-heading">Model accuracy</h2>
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
        Mean absolute error in vehicles per hour; lower is better. Version {model.version}.
      </p>
    </section>
  );
}
