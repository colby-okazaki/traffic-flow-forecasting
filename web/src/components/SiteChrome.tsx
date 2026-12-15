import type { Sensor } from "../api";
import { timeAgo } from "../format";
import { href, type Route } from "../router";
import { LogoMark } from "./Brand";
import { SearchBox } from "./SearchBox";

const REPO_URL = "https://github.com/colby-okazaki/traffic-flow-forecasting";

interface HeaderProps {
  route: Route;
  sensors: Sensor[];
  /** Newest reading, for the live indicator; null when the feed has none yet. */
  newestIso: string | null;
  live: boolean;
  now: number;
}

export function SiteHeader({ route, sensors, newestIso, live, now }: HeaderProps) {
  const current = (page: Route["page"][]) => (page.includes(route.page) ? "page" : undefined);
  return (
    <header className="site-header">
      <a href={href({ page: "map" })} className="brand" aria-label="Traffic Flow Forecasting, home">
        <LogoMark />
        <span className="brand-name">Traffic Flow Forecasting</span>
        <span className="brand-region">Los Angeles</span>
      </a>
      <SearchBox sensors={sensors} />
      <nav className="site-nav" aria-label="Main">
        <a href={href({ page: "map" })} aria-current={current(["map", "station"])}>
          Map
        </a>
        <a href={href({ page: "accuracy" })} aria-current={current(["accuracy"])}>
          Accuracy
        </a>
        <a href={href({ page: "about" })} aria-current={current(["about"])}>
          About
        </a>
      </nav>
      {live && newestIso && (
        <span className="live-status" title="Time of the newest detector reading">
          <span className="live-dot" aria-hidden />
          Live<span className="live-text"> · {timeAgo(newestIso, now)}</span>
        </span>
      )}
    </header>
  );
}

/** Shown under the text pages; the map fills the window and has none. */
export function SiteFooter() {
  return (
    <footer className="site-footer">
      <span>Independent project, not affiliated with or endorsed by Caltrans. Don&apos;t use while driving.</span>
      <span className="footer-links">
        <a href="https://pems.dot.ca.gov" target="_blank" rel="noreferrer">
          Caltrans PeMS
        </a>
        <a href={REPO_URL} target="_blank" rel="noreferrer">
          Source code
        </a>
        <span>Times in Pacific time</span>
      </span>
    </footer>
  );
}
