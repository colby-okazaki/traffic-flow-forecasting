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
      <div className="container header-inner">
        <a href={href({ page: "map" })} className="brand" aria-label="Traffic Flow Forecasting, home">
          <LogoMark />
          <span>
            Traffic Flow Forecasting <span className="brand-sub">· Los Angeles</span>
          </span>
        </a>
        <nav className="site-nav" aria-label="Main">
          <a href={href({ page: "map" })} aria-current={current(["map", "station"])}>
            Traffic map
          </a>
          <a href={href({ page: "accuracy" })} aria-current={current(["accuracy"])}>
            Accuracy
          </a>
          <a href={href({ page: "about" })} aria-current={current(["about"])}>
            About
          </a>
        </nav>
        <div className="header-end">
          <SearchBox sensors={sensors} />
          {live && newestIso && (
            <span className="live-status" title="Time of the newest detector reading">
              <span className="live-dot" aria-hidden />
              <span>
                <strong>Live</strong>
                <span className="live-text"> · updated {timeAgo(newestIso, now)}</span>
              </span>
            </span>
          )}
        </div>
      </div>
    </header>
  );
}

export function SiteFooter() {
  return (
    <footer className="site-footer">
      <div className="container">
        <div className="footer-grid">
          <div className="footer-about">
            <a href={href({ page: "map" })} className="brand">
              <LogoMark size={24} />
              <span>Traffic Flow Forecasting</span>
            </a>
            <p>
              Live speeds on Los Angeles County freeways, updated every 5 minutes, with forecasts for the next hour and typical
              traffic beyond it.
            </p>
          </div>
          <div>
            <h3>Explore</h3>
            <ul>
              <li>
                <a href={href({ page: "map" })}>Traffic map</a>
              </li>
              <li>
                <a href={href({ page: "accuracy" })}>Forecast accuracy</a>
              </li>
              <li>
                <a href={href({ page: "about" })}>How it works</a>
              </li>
            </ul>
          </div>
          <div>
            <h3>Data</h3>
            <ul>
              <li>
                <a href="https://pems.dot.ca.gov" target="_blank" rel="noreferrer">
                  Caltrans PeMS
                </a>
              </li>
              <li>
                <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">
                  OpenStreetMap
                </a>
              </li>
              <li>
                <a href="https://www.esri.com" target="_blank" rel="noreferrer">
                  Esri basemaps
                </a>
              </li>
            </ul>
          </div>
          <div>
            <h3>Project</h3>
            <ul>
              <li>
                <a href={REPO_URL} target="_blank" rel="noreferrer">
                  Source code
                </a>
              </li>
              <li>
                <a href={`${href({ page: "about" })}`}>Data feed status</a>
              </li>
            </ul>
          </div>
        </div>
        <div className="footer-bottom">
          <span>Independent project; not affiliated with or endorsed by Caltrans. Don&apos;t use while driving.</span>
          <span>Times in Pacific time</span>
        </div>
      </div>
    </footer>
  );
}
