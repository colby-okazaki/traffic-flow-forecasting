import { describe, expect, it } from "vitest";
import { shownSources } from "./regions";

describe("shownSources", () => {
  it("hides synthetic data once a real feed is present", () => {
    expect(shownSources(["pems", "synthetic"])).toEqual(["pems"]);
    expect(shownSources(["synthetic", "other"])).toEqual(["other"]);
  });

  it("keeps synthetic data when it is all there is, for offline development", () => {
    expect(shownSources(["synthetic"])).toEqual(["synthetic"]);
    expect(shownSources([])).toEqual([]);
  });
});
