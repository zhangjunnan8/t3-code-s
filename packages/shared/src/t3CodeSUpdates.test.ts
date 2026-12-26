import { describe, expect, it } from "vite-plus/test";
import { cliReleaseChannelOf } from "./cliRelease.ts";
import { isT3CodeSVersion } from "./t3CodeSUpdates.ts";
import { compareSemverVersions } from "./semver.ts";

describe("S release versions", () => {
  it("keeps upstream provenance out of channel selection and compares numeric S revisions", () => {
    const versions = [
      "0.1.14-nightly.20261130.5465-s.2",
      "0.1.14-nightly.20261130.5465-s.3",
      "0.1.14-nightly.20261130.5465-s.4",
      "0.1.14-nightly.20261130.5465-s.10",
      "0.1.14-s.1",
      "0.1.15-s.1",
      "0.1.15-s.2",
      "0.1.15-s.3",
    ];
    for (const version of versions) {
      expect(isT3CodeSVersion(version)).toBe(true);
      expect(cliReleaseChannelOf(version)).toBe("stable");
    }
    expect(compareSemverVersions(versions[3]!, versions[1]!)).toBeGreaterThan(0);
    expect(compareSemverVersions("0.1.15-s.3", "0.1.15-s.2")).toBeGreaterThan(0);
    expect(compareSemverVersions("0.1.15-s.2", "0.1.15-s.1")).toBeGreaterThan(0);
    expect(compareSemverVersions("0.1.15-s.2", "0.1.14-nightly.20261130.5465-s.4")).toBeGreaterThan(
      0,
    );
    expect(compareSemverVersions("0.1.15-s.1", "0.1.14-nightly.20261130.5465-s.4")).toBeGreaterThan(
      0,
    );
    expect(compareSemverVersions("0.1.14-nightly.20261130.5465-s.4", "0.1.15-s.1")).toBeLessThan(0);
    for (const version of ["0.1.14", "0.1.15", "0.1.14-nightly.20261130.5465", "0.1.14-s.3.bad"])
      expect(isT3CodeSVersion(version)).toBe(false);
  });
});
