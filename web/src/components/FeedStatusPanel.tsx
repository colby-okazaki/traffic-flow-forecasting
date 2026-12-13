import type { FeedStatus } from "../api";
import { formatReasons, interval, timeAgo } from "../format";
import { REGION_ORDER, regionFor, shownSources } from "../regions";

const HEALTH_LABEL: Record<FeedStatus["health"], string> = {
  healthy: "Healthy",
  stale: "Stale",
  failing: "Failing",
};

/** Feeds in the same order as the region tabs; unknown sources go last, alphabetically. */
function byRegionOrder(a: FeedStatus, b: FeedStatus) {
  const rank = (s: string) => (REGION_ORDER.includes(s) ? REGION_ORDER.indexOf(s) : REGION_ORDER.length);
  return rank(a.source) - rank(b.source) || a.source.localeCompare(b.source);
}

/** One card per data feed: is ingestion running, what it stored and what it rejected. */
export function FeedStatusPanel({ feeds: all, hours, now }: { feeds: FeedStatus[]; hours: number; now: number }) {
  const shown = new Set(shownSources(all.map((f) => f.source)));
  const feeds = all.filter((f) => shown.has(f.source));
  return (
    <section className="panel" aria-labelledby="feeds-heading">
      <h2 id="feeds-heading">Data feeds</h2>
      <p className="muted">Ingestion health from the audit log, with totals for the last {hours} h.</p>
      {feeds.length === 0 ? (
        <p className="muted feeds-empty">No ingestion runs recorded yet.</p>
      ) : (
        <div className="feeds">
          {[...feeds].sort(byRegionOrder).map((f) => (
            <FeedCard key={f.source} feed={f} hours={hours} now={now} />
          ))}
        </div>
      )}
    </section>
  );
}

function FeedCard({ feed, hours, now }: { feed: FeedStatus; hours: number; now: number }) {
  const region = regionFor(feed.source);
  const reasons = formatReasons(feed.rejectedReasons);
  const schedule = [
    `Last run ${timeAgo(feed.lastRun.startedAt, now)}`,
    feed.expectedEveryMinutes ? `runs every ${interval(feed.expectedEveryMinutes)}` : "runs on demand",
    feed.newestReadingAt
      ? region.live
        ? `newest reading ${timeAgo(feed.newestReadingAt, now)}`
        : `data through ${new Date(feed.newestReadingAt).toLocaleDateString(undefined, { dateStyle: "medium", timeZone: region.timeZone })}`
      : "no readings yet",
  ];

  return (
    <article className={`feed feed-${feed.health}`}>
      <header className="feed-head">
        <div>
          <h3>{region.label}</h3>
          <code className="muted">{feed.source}</code>
        </div>
        <span className={`badge badge-${feed.health}`}>
          <span className="badge-dot" aria-hidden />
          {HEALTH_LABEL[feed.health]}
        </span>
      </header>
      {feed.problem && <p className={`feed-problem feed-problem-${feed.health}`}>{feed.problem}</p>}
      <p className="muted">{schedule.join(" · ")}</p>
      <dl className="feed-stats">
        <div>
          <dt>Runs ({hours} h)</dt>
          <dd>
            {feed.runs.toLocaleString()}
            {feed.failedRuns > 0 && <small className="feed-failed"> {feed.failedRuns.toLocaleString()} failed</small>}
          </dd>
        </div>
        <div>
          <dt>Rows stored</dt>
          <dd>{feed.rowsInserted.toLocaleString()}</dd>
        </div>
        <div>
          <dt>Rows rejected</dt>
          <dd>{feed.rowsRejected.toLocaleString()}</dd>
        </div>
      </dl>
      {reasons && <p className="muted feed-reasons">Rejected: {reasons}</p>}
    </article>
  );
}
