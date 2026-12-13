export interface Region {
  label: string;
  /** Traffic patterns only make sense in local clock time (rush hour is 8 a.m. where the road is). */
  timeZone: string;
  live: boolean;
  /** Generated data for development and tests: hidden from the dashboard once a real feed has data. */
  devOnly?: boolean;
  attribution?: string;
}

export const REGIONS: Record<string, Region> = {
  pems: {
    label: "Los Angeles (live)",
    timeZone: "America/Los_Angeles",
    live: true,
    attribution:
      "Traffic data: Caltrans Performance Measurement System (PeMS), District 7, published every 5 minutes. " +
      "Charts and forecasts use only detectors that measured the traffic; the map fills in Caltrans estimates where " +
      "detectors are not reporting. Times shown in Pacific time.",
  },
  synthetic: {
    label: "Synthetic (Los Angeles)",
    timeZone: "America/Los_Angeles",
    live: false,
    devOnly: true,
    attribution: "Generated data for trying the dashboard; not real traffic.",
  },
};

export const REGION_ORDER = Object.keys(REGIONS);

export const regionFor = (source: string): Region => REGIONS[source] ?? { label: source, timeZone: "UTC", live: false };

/** Sources to show: development-only ones (synthetic data) only when no real source is present. */
export function shownSources(sources: string[]): string[] {
  const real = sources.filter((s) => !REGIONS[s]?.devOnly);
  return real.length ? real : sources;
}
