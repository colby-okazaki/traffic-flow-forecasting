export interface Region {
  label: string;
  /** Traffic patterns only make sense in local clock time (rush hour is 8 a.m. where the road is). */
  timeZone: string;
  live: boolean;
  attribution?: string;
}

export const REGIONS: Record<string, Region> = {
  mndot: {
    label: "Minneapolis–St Paul (live)",
    timeZone: "America/Chicago",
    live: true,
    attribution: "Traffic data: Minnesota Department of Transportation, updated every 30 seconds. Times shown in Central time.",
  },
  webtris: {
    label: "London (historical)",
    timeZone: "Europe/London",
    live: false,
    attribution: "Traffic data: National Highways WebTRIS, published under the Open Government Licence. Times shown in UK local time.",
  },
  synthetic: { label: "Synthetic (Los Angeles)", timeZone: "America/Los_Angeles", live: false },
};

export const REGION_ORDER = Object.keys(REGIONS);

export const regionFor = (source: string): Region => REGIONS[source] ?? { label: source, timeZone: "UTC", live: false };
