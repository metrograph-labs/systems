import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { instantsOf, localTime, type WallPrecision, wallInstant, wallText } from "./clock.ts";

const at = (iso: string): number => Date.parse(iso);
const ZONES = ["UTC", "Europe/Berlin", "America/Chicago", "America/Santiago", "Asia/Kolkata", "Australia/Lord_Howe", "Pacific/Apia"];

/** The runs of each property. The seed is fixed, so a failure repeats. */
const RUNS = { seed: 20261222, numRuns: 400 } as const;

describe("wallText", () => {
  it("gives the date and the time on the clock of the zone, to the precision", () => {
    const instant = at("2026-12-03T15:04:05.678Z");
    expect(wallText(instant, "America/New_York")).toBe("2026-12-03 10:04:05");
    expect(wallText(instant, "America/New_York", "minute")).toBe("2026-12-03 10:04");
    expect(wallText(instant, "Asia/Kolkata", "ms")).toBe("2026-12-03 20:34:05.678");
    // An instant before 1970 goes down to the start of its millisecond, not up.
    expect(wallText(-1, "UTC", "ms")).toBe("1969-12-31 23:59:59.999");
    expect(wallText(-0.5, "UTC", "ms")).toBe("1969-12-31 23:59:59.999");
  });

  it("gives undefined for a name that is not a zone, for no date and for a year out of 1 to 9999", () => {
    expect(wallText(0, "Mars/Olympus")).toBeUndefined();
    expect(wallText(Number.NaN, "UTC")).toBeUndefined();
    expect(wallText(at("+010000-01-01T00:00:00Z"), "UTC")).toBeUndefined();
  });
});

describe("wallInstant", () => {
  it("reads the minute, the second and the fraction, with a space or a T", () => {
    expect(wallInstant("2026-12-03 10:04", "America/New_York")).toBe(at("2026-12-03T15:04:00Z"));
    expect(wallInstant("2026-12-03T10:04:05", "America/New_York")).toBe(at("2026-12-03T15:04:05Z"));
    expect(wallInstant("2026-12-03 10:04:05.6", "America/New_York")).toBe(at("2026-12-03T15:04:05.600Z"));
    expect(wallInstant("0050-01-01 00:00", "UTC")).toBe(at("0050-01-01T00:00:00Z"));
  });

  it("gives the first of two instants, and the end of a gap", () => {
    // Berlin on 2026-10-25: 02:30 occurs at 00:30 and at 01:30 UTC
    expect(wallInstant("2026-10-25 02:30", "Europe/Berlin")).toBe(at("2026-10-25T00:30:00Z"));
    // Berlin on 2026-03-29: the clock goes from 02:00 to 03:00 at 01:00 UTC
    expect(wallInstant("2026-03-29 02:30", "Europe/Berlin")).toBe(at("2026-03-29T01:00:00Z"));
  });

  it("gives undefined for each other text", () => {
    const bad = ["", "now", "2026-12-03", "2026-02-29 10:00", "2026-13-01 10:00", "2026-12-03 24:00", "2026-12-03 10:60", "2026-12-03 10:04:60", "2026-12-03 10:04:05.1234", " 2026-12-03 10:04", "2026-12-03T10:04Z", "2026-12-03 10:04+01:00"];
    for (const text of bad) expect(wallInstant(text, "UTC"), text).toBeUndefined();
    expect(wallInstant("2026-12-03 10:04", "Mars/Olympus")).toBeUndefined();
    expect(wallInstant(undefined as unknown as string, "UTC")).toBeUndefined();
  });

  it("is the inverse of wallText: it gives the first instant that has the text", () => {
    const instants = fc.integer({ min: at("1975-01-01T00:00:00Z"), max: at("2060-01-01T00:00:00Z") });
    // These instants are near a change of the offset, where a text has two instants.
    const nearChange = fc.tuple(fc.constantFrom(at("2026-10-25T01:00:00Z"), at("2026-11-01T07:00:00Z"), at("2026-04-04T15:00:00Z")), fc.integer({ min: -7_200_000, max: 7_200_000 })).map(([change, by]) => change + by);
    let twice = 0;
    fc.assert(
      fc.property(fc.oneof(instants, nearChange), fc.constantFrom(...ZONES), (instant, zone) => {
        const text = wallText(instant, zone, "ms") as string;
        const local = localTime(instant, zone);
        const wall = instant + (local?.offset ?? Number.NaN) * 60_000;
        const all = instantsOf(wall, zone) as number[];
        if (all.length === 2) twice += 1;
        expect(all).toContain(instant);
        expect(wallInstant(text, zone)).toBe(all[0]);
        expect(wallText(all[0] as number, zone, "ms")).toBe(text);
      }),
      RUNS,
    );
    expect(twice).toBeGreaterThan(5);
  });

  it("goes down to the start of the minute and of the second", () => {
    const steps: Readonly<Record<Exclude<WallPrecision, "ms">, number>> = { minute: 60_000, second: 1000 };
    fc.assert(
      fc.property(fc.integer({ min: -(2 ** 40), max: 2 ** 41 }), fc.constantFrom("minute" as const, "second" as const), (instant, precision) => {
        expect(wallInstant(wallText(instant, "UTC", precision) as string, "UTC")).toBe(Math.floor(instant / steps[precision]) * steps[precision]);
      }),
      RUNS,
    );
  });
});
