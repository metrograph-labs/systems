import { readFileSync } from "node:fs";
import { quantity } from "@mark1russell7/quantity";
import { amountOf } from "@mark1russell7/quantity/structure";
import { deriveSeed, random } from "@mark1russell7/rigor-generators";
import { equivariant, invariant, relationProperty } from "@mark1russell7/rigor-testkit/metamorphic";
import type { AnyStructure } from "@mark1russell7/structures/catalog";
import { checkClaims, checkPackage } from "@mark1russell7/structures/catalog";
import { lawFailures } from "@mark1russell7/structures/laws";
import fc from "fast-check";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { CivilDate } from "./clock.ts";
import { addDays, dateOf, instantNanos, localTime, offsetChanges } from "./clock.ts";
import type { Duration, Instant, TimeInterval, TimeIntervals } from "./structure.ts";
import {
  CALENDAR_INSTANTS,
  DAYS,
  DAY_LATTICE,
  DAY_TEXT,
  DURATIONS,
  DURATION_ADD,
  DURATION_LATTICE,
  DURATION_TEXT,
  DURATION_TO_AMOUNT,
  DURATION_TO_AMOUNT_ORDER,
  INSTANTS,
  INSTANT_LATTICE,
  INSTANT_RFC3339,
  INSTANT_SHIFT,
  TIME_INTERVALS,
  TIME_INTERVALS_JSON,
  TIME_INTERVALS_LATTICE,
  TIME_INTERVALS_SHIFT,
  TYPES,
  dayIntervals,
  dayOf,
  dayStart,
  dayStartsIn,
  durationBetween,
  equalIntervals,
  intersectionOf,
  isTimeIntervals,
  shiftInstant,
  shiftIntervals,
  unionOf,
} from "./structure.ts";

const SEED = 20261229;
/** The run of the law checks of `@mark1russell7/structures`. Each law gets its own seed from this seed, its path and its name. */
const LAW_RUN = { seed: SEED, samples: 200 };
const MANIFEST = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as Parameters<typeof checkPackage>[0];
/** This function gives the names of the claimed laws that fail, in a structure and in its parts. */
const failedLaws = (structure: AnyStructure): readonly string[] => lawFailures(checkClaims(structure, LAW_RUN)).map(({ law }) => law);
const seeds = (label: string): { seed: number; numRuns: number } => ({ seed: deriveSeed(SEED, label), numRuns: 300 });
const drawn = <T>(domain: { readonly sample: (draw: ReturnType<typeof random>) => T }): fc.Arbitrary<T> => fc.integer({ min: 0 }).map((seed) => domain.sample(random(seed)));
const [durations, instants, days, sets] = [drawn(DURATIONS), drawn(INSTANTS), drawn(DAYS), drawn(TIME_INTERVALS)];
const at = (text: string): Instant => instantNanos(text) as Instant;
const HOUR = 3_600_000_000_000n;

describe("the laws of the entry /structure", () => {
  it.each(TYPES.map((type) => [type.name, type] as const))("%s has each law that it claims", (_, type) => {
    expect(checkPackage(MANIFEST, { TYPES: [type] }, LAW_RUN).problems).toEqual([]);
  });

  it("has the laws of a domain for the instants of the calendar, and each of them is an instant", () => {
    const on = <S extends object>(structure: S): S => ({ ...structure, carrier: CALENDAR_INSTANTS });
    const lattice = { ...on(INSTANT_LATTICE), meet: on(INSTANT_LATTICE.meet), join: on(INSTANT_LATTICE.join) };
    const calendar = { name: "calendar", domain: CALENDAR_INSTANTS, codecs: [INSTANT_RFC3339], structures: [lattice], maps: [] };
    expect(checkPackage(MANIFEST, { TYPES: [calendar] }, LAW_RUN).problems).toEqual([]);
    expect([at("0001-01-01T00:00:00Z"), at("9999-12-31T23:59:59.999999999Z")].map(CALENDAR_INSTANTS.contains)).toEqual([true, true]);
    expect([at("0001-01-01T00:00:00Z") - 1n, at("9999-12-31T23:59:59.999999999Z") + 1n].map(CALENDAR_INSTANTS.contains)).toEqual([false, false]);
  });
});

describe("a wrong operation breaks its law", () => {
  const withOp = <S extends { readonly op: object }>(structure: S, apply: (a: never, b: never) => unknown): S => ({ ...structure, op: { ...structure.op, apply } });
  const withLeq = <S extends { readonly leq: object }>(structure: S, apply: (a: never, b: never) => boolean): S => ({ ...structure, leq: { ...structure.leq, apply } });
  const withAct = <S extends { readonly act: object }>(structure: S, apply: (by: Duration, value: never) => unknown): object => ({ ...structure, act: { ...structure.act, apply } });
  const withMap = <S extends { readonly map: object }>(structure: S, apply: (value: never) => unknown): object => ({ ...structure, map: { ...structure.map, apply } });
  const minus = (a: bigint, b: bigint): bigint => a - b;
  const size = (a: bigint): bigint => (a < 0n ? -a : a);
  /** The one interval from the first start to the last end: the wrong union of two intervals with a gap. */
  const hull = (a: TimeIntervals, b: TimeIntervals): TimeIntervals => {
    const all = unionOf(a, b);
    return all.length === 0 ? [] : [{ from: (all[0] as TimeInterval).from, to: (all.at(-1) as TimeInterval).to }];
  };
  const [berlin, amounts] = [dayStartsIn("Europe/Berlin"), DURATION_TO_AMOUNT.map.apply];

  const cases: ReadonlyArray<readonly [law: string, fault: string, structure: object]> = [
    ["closed", "a sum as a number", withOp(DURATION_ADD, (a: bigint, b: bigint) => Number(a + b))],
    ["associative", "a difference of durations", withOp(DURATION_ADD, minus)],
    ["commutative", "a difference of durations", withOp(DURATION_ADD, minus)],
    ["leftIdentity", "a difference of durations", withOp(DURATION_ADD, minus)],
    ["rightIdentity", "an identity of 1 ns", { ...DURATION_ADD, identity: { ...DURATION_ADD.identity, value: 1n } }],
    ["inverseClosed", "an inverse as a number", { ...DURATION_ADD, inverse: { ...DURATION_ADD.inverse, apply: (a: Duration) => -Number(a) } }],
    ["leftInverse", "an inverse that keeps the sign", { ...DURATION_ADD, inverse: { ...DURATION_ADD.inverse, apply: (a: Duration) => a } }],
    ["rightInverse", "an inverse that keeps the sign", { ...DURATION_ADD, inverse: { ...DURATION_ADD.inverse, apply: (a: Duration) => a } }],
    ["antisymmetric", "an order of the signs of the durations", withLeq(DURATION_LATTICE, (a: bigint, b: bigint) => a <= 0n || b > 0n)],
    ["meetAgrees", "the longer duration as the shorter one", { ...DURATION_LATTICE, meet: DURATION_LATTICE.join }],
    ["reflexive", "a strict order of the instants", withLeq(INSTANT_LATTICE, (a: bigint, b: bigint) => a < b)],
    ["transitive", "an order of the instants with a tolerance", withLeq(INSTANT_LATTICE, (a: bigint, b: bigint) => (a % 7n) - (b % 7n) < 2n)],
    ["total", "an order of equal instants only", withLeq(INSTANT_LATTICE, (a: bigint, b: bigint) => a === b)],
    ["joinAgrees", "the earlier instant as the later one", { ...INSTANT_LATTICE, join: INSTANT_LATTICE.meet }],
    ["meetAbsorbs", "a sum of instants as the later one", { ...INSTANT_LATTICE, join: withOp(INSTANT_LATTICE.join, (a: bigint, b: bigint) => a + b) }],
    ["joinAbsorbs", "a sum of instants as the earlier one", { ...INSTANT_LATTICE, meet: withOp(INSTANT_LATTICE.meet, (a: bigint, b: bigint) => a + b) }],
    ["actionClosed", "a shift that gives a number", withAct(INSTANT_SHIFT, (by, instant: Instant) => Number(instant + by))],
    ["actionIdentity", "a shift with 1 ns more", withAct(INSTANT_SHIFT, (by, instant: Instant) => instant + by + 1n)],
    ["actionAssociative", "a shift by the size of the duration", withAct(INSTANT_SHIFT, (by, instant: Instant) => instant + size(by))],
    ["actionAssociative", "a shift in whole seconds", withAct(INSTANT_SHIFT, (by, instant: Instant) => instant + (by / 1_000_000_000n) * 1_000_000_000n)],
    ["keepsOperations", "a duration as an amount of whole seconds", withMap(DURATION_TO_AMOUNT, (a: Duration) => amounts((a / 1_000_000_000n) * 1_000_000_000n))],
    ["injective", "a duration as an amount of whole seconds", withMap(DURATION_TO_AMOUNT, (a: Duration) => amounts((a / 1_000_000_000n) * 1_000_000_000n))],
    ["keepsIdentities", "an amount with 1 ns more", withMap(DURATION_TO_AMOUNT, (a: Duration) => amounts(a + 1n))],
    ["keepsInverses", "an amount with no sign", withMap(DURATION_TO_AMOUNT, (a: Duration) => amounts(size(a)))],
    ["mapClosed", "an amount in minutes", withMap(DURATION_TO_AMOUNT, (a: Duration) => ({ ...amounts(a), unit: "min" }))],
    ["keepsOrder", "an amount with the other sign", withMap(DURATION_TO_AMOUNT_ORDER, (a: Duration) => amounts(-a))],
    ["total", "an order of the days of one year", withLeq(DAY_LATTICE, (a: string, b: string) => a.slice(0, 4) === b.slice(0, 4) && a <= b)],
    ["antisymmetric", "an order of the centuries", withLeq(DAY_LATTICE, (a: string, b: string) => a.slice(0, 2) <= b.slice(0, 2))],
    ["leftIdentity", "a last day in 2026", { ...DAY_LATTICE, meet: { ...DAY_LATTICE.meet, identity: { ...DAY_LATTICE.meet.identity, value: "2026-12-31" } } }],
    ["keepsOrder", "the days from the end of the calendar", withMap(berlin, (day: CivilDate) => -berlin.map.apply(day))],
    ["keepsOperations", "the days from the end of the calendar", withMap(berlin, (day: CivilDate) => -berlin.map.apply(day))],
    ["mapClosed", "a day as its text", withMap(berlin, (day: CivilDate) => day)],
    ["distributive", "a union that fills the gap", { ...TIME_INTERVALS_LATTICE, join: withOp(TIME_INTERVALS_LATTICE.join, hull) }],
    ["joinAgrees", "a union that keeps only the first set", { ...TIME_INTERVALS_LATTICE, join: withOp(TIME_INTERVALS_LATTICE.join, (a: TimeIntervals) => a) }],
    ["closed", "a union that does not join two intervals", withOp(TIME_INTERVALS_LATTICE.join, (a: TimeIntervals, b: TimeIntervals) => [...a, ...b])],
    ["idempotent", "a union that does not join two intervals", withOp(TIME_INTERVALS_LATTICE.join, (a: TimeIntervals, b: TimeIntervals) => [...a, ...b])],
    ["closed", "an intersection with the ends that touch", withOp(TIME_INTERVALS_LATTICE.meet, (a: TimeIntervals, b: TimeIntervals) => a.flatMap((x) => b.filter((y) => x.to === y.from).map((y) => ({ from: x.to, to: y.from }))))],
    ["actionDistributive", "a shift of the first interval only", withAct(TIME_INTERVALS_SHIFT, (by, set: TimeIntervals) => unionOf(shiftIntervals(by, set.slice(0, 1)), set.slice(1)))],
    ["encodesToJson", "a duration with no JSON", { ...DURATION_TEXT, encode: { ...DURATION_TEXT.encode, apply: () => undefined } }],
    ["decodesBack", "a duration as a double", { ...DURATION_TEXT, encode: { ...DURATION_TEXT.encode, apply: (a: Duration) => BigInt(Math.trunc(Number(a) / 1000) * 1000).toString() } }],
    ["decodesBack", "an instant as a text of milliseconds", { ...INSTANT_RFC3339, encode: { ...INSTANT_RFC3339.encode, apply: (a: Instant) => new Date(Number(a / 1_000_000n)).toISOString() } }],
    ["refusesForeign", "a decoder of dates that Date.parse reads", { ...DAY_TEXT, decode: { ...DAY_TEXT.decode, apply: (json: unknown) => ({ tag: Number.isNaN(Date.parse(String(json))) ? "err" : "ok", value: json }) } }],
    ["refusesForeign", "a decoder of intervals in each order", { ...TIME_INTERVALS_JSON, decode: { ...TIME_INTERVALS_JSON.decode, apply: () => ({ tag: "ok", value: [] }) } }],
  ];

  it.each(cases)("%s: %s", (law, _, structure) => {
    expect(failedLaws(structure as AnyStructure)).toContain(law);
  });

  it("names each claimed law of the entry in the cases above", () => {
    const parts = TYPES.flatMap((type) => [...type.codecs, ...type.structures, ...type.maps]).flatMap((part): ReadonlyArray<{ readonly claims: object }> => ("meet" in part ? [part, part.meet, part.join] : [part]));
    const claimed = new Set(parts.flatMap(({ claims }) => Object.keys(claims)));
    const shown = new Set(cases.map(([law]) => law));
    expect([...claimed].filter((law) => !shown.has(law))).toEqual([]);
  });
});

describe("a duration and an instant", () => {
  it("move an instant to each other instant with one duration", () => {
    fc.assert(
      fc.property(instants, instants, durations, (a, b, by) => {
        expect(shiftInstant(durationBetween(a, b), a)).toBe(b);
        expect(durationBetween(a, shiftInstant(by, a))).toBe(by);
      }),
      seeds("between"),
    );
  });

  it("keep the duration between two instants when the two move", () => {
    const together = invariant<readonly [Instant, Instant], Duration, Duration>("a shift of the two", {
      param: durations,
      change: ([a, b], by) => [shiftInstant(by, a), shiftInstant(by, b)],
      equal: (a, b) => a === b,
    });
    const between = ([a, b]: readonly [Instant, Instant]): Duration => durationBetween(a, b);
    fc.assert(relationProperty(between, together, fc.tuple(instants, instants)), seeds("together"));
  });

  it("keep the order of two instants when the two move", () => {
    fc.assert(
      fc.property(instants, instants, durations, (a, b, by) => a < b === shiftInstant(by, a) < shiftInstant(by, b)),
      seeds("order"),
    );
  });

  it("are the same time as the amount of a quantity", () => {
    expect(DURATION_TO_AMOUNT.map.apply(90n * 60n * 1_000_000_000n)).toEqual(amountOf(quantity(1.5, "h")));
    expect(DURATION_TO_AMOUNT.back.apply(amountOf(quantity(2, "us")))).toBe(2000n);
    // a third of a nanosecond is an amount of time, and it is not a duration
    expect(DURATION_TO_AMOUNT.back.apply({ value: { n: 1n, d: 3_000_000_000n }, unit: "s" })).toBeUndefined();
  });

  it("show an instant that has no text of the calendar as its count", () => {
    expect(INSTANTS.show(0n)).toBe("1970-01-01T00:00:00Z");
    expect(INSTANTS.show(10n ** 30n)).toBe(`${10n ** 30n} ns from 1970`);
  });

  it("give no RFC 3339 text for an instant out of the calendar", () => {
    expect(INSTANT_RFC3339.encode.apply(at("9999-12-31T23:59:59Z"))).toBe("9999-12-31T23:59:59Z");
    expect(() => INSTANT_RFC3339.encode.apply(at("9999-12-31T23:59:59Z") + 1_000_000_000n)).toThrow(new RangeError("the instant 253402300800000000000 ns from 1970 is out of the years 1 to 9999: it has no RFC 3339 text"));
  });
});

/** Three zones and their two days of the clock change in 2026, each with its count of hours. Sydney is in the southern half of the Earth. */
const CHANGES = [
  ["America/New_York", [["2026-03-08", 23n], ["2026-11-01", 25n]]],
  ["Europe/Berlin", [["2026-03-29", 23n], ["2026-10-25", 25n]]],
  ["Australia/Sydney", [["2026-04-05", 25n], ["2026-10-04", 23n]]],
] as const;

interface DayOperations {
  readonly start: (day: CivilDate, zone: string) => Instant | undefined;
  readonly of: (instant: Instant, zone: string) => CivilDate | undefined;
}

/** The laws of the map between the days and the instants. Each law is on the two days of the clock change and on the days near them. */
const DAY_LAWS: Readonly<Record<string, (ops: DayOperations, zone: string, day: CivilDate, into: Duration) => boolean>> = {
  "the day of its start is the day": ({ start, of }, zone, day) => of(start(day, zone) as Instant, zone) === day,
  "the instant before the start is in the day before": ({ start, of }, zone, day) => of((start(day, zone) as Instant) - 1n, zone) === addDays(day, -1),
  "an instant is in its day": ({ start, of }, zone, day, into) => {
    const instant = (start(day, zone) as Instant) + into;
    const shown = of(instant, zone) as CivilDate;
    return (start(shown, zone) as Instant) <= instant && instant < (start(addDays(shown, 1) as CivilDate, zone) as Instant);
  },
};

const brokenDayLaws = (ops: DayOperations, zone: string, changes: readonly CivilDate[]): readonly string[] => {
  const near = fc.tuple(fc.constantFrom(...changes), fc.integer({ min: -2, max: 2 })).map(([day, by]) => addDays(day, by) as CivilDate);
  const into = fc.oneof(fc.integer({ min: 0, max: 26 * 60 }).map((minutes) => BigInt(minutes) * 60_000_000_000n), fc.bigInt(0n, 26n * HOUR));
  return Object.entries(DAY_LAWS)
    .filter(([name, law]) => fc.check(fc.property(near, into, (day, time) => law(ops, zone, day, time)), seeds(`${zone}/${name}`)).failed)
    .map(([name]) => name);
};

describe.each(CHANGES)("a day in %s", (zone, changes) => {
  const changed = changes.map(([day]) => day);

  it("has 23 or 25 hours on the two days of the clock change, and 24 hours on the days near them", () => {
    for (const [day, hours] of changes) {
      const length = (by: number): Duration => {
        const [interval] = dayIntervals(addDays(day, by) as CivilDate, zone) as TimeIntervals;
        return durationBetween((interval as TimeInterval).from, (interval as TimeInterval).to);
      };
      expect([-1, 0, 1].map(length), day).toEqual([24n * HOUR, hours * HOUR, 24n * HOUR]);
    }
    const all = offsetChanges(Date.UTC(2026, 0, 1), Date.UTC(2027, 0, 1), zone);
    expect(all?.map((change) => dateOf(change, zone))).toEqual(changed);
  });

  it("agrees with the instants of the zone", () => {
    expect(brokenDayLaws({ start: dayStart, of: dayOf }, zone, changed)).toEqual([]);
  });

  it("does not agree for a wrong map", () => {
    const winter = (localTime(Date.UTC(2026, 0, 1), zone)?.offset as number) * 60_000_000_000;
    const midnight = (day: CivilDate): Instant => at(`${day}T00:00:00Z`);
    const wrong: Readonly<Record<string, DayOperations>> = {
      "the start in UTC": { start: midnight, of: dayOf },
      "one offset for the full year": { start: (day) => midnight(day) - BigInt(winter), of: dayOf },
      "a day of 24 hours after the day before": { start: (day) => (dayStart(addDays(day, -1) as CivilDate, zone) as Instant) + 24n * HOUR, of: dayOf },
      "the day in UTC": { start: dayStart, of: (instant) => dayOf(instant, "UTC") },
    };
    const none = Object.entries(wrong).filter(([, ops]) => brokenDayLaws(ops, zone, changed).length === 0);
    expect(none.map(([name]) => name)).toEqual([]);
    // each law is broken by one of the wrong maps
    const broken = new Set(Object.values(wrong).flatMap((ops) => brokenDayLaws(ops, zone, changed)));
    expect([...broken].sort()).toEqual(Object.keys(DAY_LAWS).sort());
  });

  it("starts where the day before ends, with no common instant", () => {
    for (const day of changed) {
      const five = [-2, -1, 0, 1, 2].map((by) => dayIntervals(addDays(day, by) as CivilDate, zone) as TimeIntervals);
      const all = five.reduce(unionOf, []);
      expect(all).toEqual([{ from: dayStart(addDays(day, -2) as CivilDate, zone), to: dayStart(addDays(day, 3) as CivilDate, zone) }]);
      for (const [i, one] of five.entries()) for (const other of five.slice(i + 1)) expect(intersectionOf(one, other)).toEqual([]);
    }
  });

  it("keeps the action of the durations on its instants", () => {
    const near = fc.tuple(fc.constantFrom(...changed), fc.bigInt(-30n * HOUR, 30n * HOUR)).map(([day, by]) => (dayStart(day, zone) as Instant) + by);
    const few = fc.bigInt(-50n * HOUR, 50n * HOUR);
    fc.assert(
      fc.property(near, few, few, (instant, a, b) => shiftInstant(a + b, instant) === shiftInstant(a, shiftInstant(b, instant))),
      seeds(`${zone}/action`),
    );
  });
});

describe("a day and an instant", () => {
  it("are two types, and the map needs a time zone", () => {
    expectTypeOf<CivilDate>().not.toExtend<Instant>();
    expectTypeOf<Instant>().not.toExtend<CivilDate>();
    // @ts-expect-error -- the zone is not optional
    expect(dayStart("2026-12-03")).not.toBe(dayStart("2026-12-03", "Asia/Tokyo"));
    // @ts-expect-error -- a day is not an instant
    expect(INSTANTS.contains("2026-12-03")).toBe(false);
    // @ts-expect-error -- an instant is not a day
    expect(DAYS.contains(0n)).toBe(false);
    expect(DAY_TEXT.decode.apply("2026-12-03T00:00:00Z").tag).toBe("err");
    expect(INSTANT_RFC3339.decode.apply("2026-12-03").tag).toBe("err");
  });

  it("give different instants for one day in two zones", () => {
    expect(dayStart("2026-12-03", "Asia/Tokyo")).toBe(at("2026-12-02T15:00:00Z"));
    expect(dayStart("2026-12-03", "America/New_York")).toBe(at("2026-12-03T05:00:00Z"));
    expect(dayOf(at("2026-12-03T02:00:00Z"), "America/New_York")).toBe("2026-12-02");
    expect(dayOf(at("2026-12-03T02:00:00Z"), "Asia/Tokyo")).toBe("2026-12-03");
  });

  it("have the same day there and back for each day of the calendar", () => {
    fc.assert(
      fc.property(days, fc.constantFrom("UTC", ...CHANGES.map(([zone]) => zone)), (day, zone) => dayOf(dayStart(day, zone) as Instant, zone) === day),
      seeds("back"),
    );
  });

  it("read the nanosecond before 1970 as the day before", () => {
    expect([dayOf(-1n, "UTC"), dayOf(0n, "UTC"), dayOf(-86_400_000_000_000n, "UTC")]).toEqual(["1969-12-31", "1970-01-01", "1969-12-31"]);
  });

  it("start a day after 00:00 when the change of the clock skips 00:00", () => {
    // on 2018-11-04 the clock of São Paulo went from 00:00 to 01:00
    expect(dayStart("2018-11-04", "America/Sao_Paulo")).toBe(at("2018-11-04T03:00:00Z"));
    expect(dayIntervals("2018-11-04", "America/Sao_Paulo")).toEqual([{ from: at("2018-11-04T03:00:00Z"), to: at("2018-11-05T02:00:00Z") }]);
  });

  it("give no instant for the day that Samoa skipped, and the map of that zone keeps its laws", () => {
    expect(dayIntervals("2011-12-30", "Pacific/Apia")).toEqual([]);
    expect(dayStart("2011-12-30", "Pacific/Apia")).toBe(dayStart("2011-12-31", "Pacific/Apia"));
    expect(failedLaws(dayStartsIn("Pacific/Apia"))).toEqual([]);
  });

  it("can show the day before again after the start of a day", () => {
    // on 2010-11-07 the clock of St. John's went from 00:01 back to 23:01
    const start = dayStart("2010-11-07", "America/St_Johns") as Instant;
    const shown = [0n, 60_000_000_000n, HOUR + 60_000_000_000n].map((by) => dayOf(start + by, "America/St_Johns"));
    expect(shown).toEqual(["2010-11-07", "2010-11-06", "2010-11-07"]);
  });

  it("have no map for a bad day or a bad zone", () => {
    expect([dayStart("2026-02-29", "UTC"), dayStart("2026-12-03", "Mars/Base"), dayIntervals("2026-02-29", "UTC"), dayIntervals("2026-12-03", "Mars/Base")]).toEqual([undefined, undefined, undefined, undefined]);
    expect([dayOf(0n, "Mars/Base"), dayOf(at("9999-12-31T23:59:59Z") + HOUR, "UTC"), dayOf(10n ** 30n, "UTC")]).toEqual([undefined, undefined, undefined]);
    expect(() => dayStartsIn("Mars/Base")).toThrow(RangeError);
    expect(() => dayStartsIn("UTC").map.apply("2026-02-29")).toThrow("2026-02-29 has no start in the zone UTC");
  });

  it("have an end for the last day of the calendar", () => {
    expect(dayIntervals("9999-12-31", "UTC")).toEqual([{ from: at("9999-12-31T00:00:00Z"), to: at("9999-12-31T23:59:59.999999999Z") + 1n }]);
  });
});

describe("the intervals of time", () => {
  const one = (from: string, to: string): TimeInterval => ({ from: at(`2026-12-03T${from}:00Z`), to: at(`2026-12-03T${to}:00Z`) });
  const has = (set: TimeIntervals, instant: Instant): boolean => set.some(({ from, to }) => from <= instant && instant < to);

  it("give a list of two intervals for a union with a gap", () => {
    const [morning, evening] = [one("08:00", "10:00"), one("18:00", "20:00")];
    expect(unionOf([evening], [morning])).toEqual([morning, evening]);
    expect(intersectionOf([evening], [morning])).toEqual([]);
  });

  it("give one interval for a union of two that touch or that have common instants", () => {
    expect(unionOf([one("08:00", "10:00")], [one("10:00", "12:00")])).toEqual([one("08:00", "12:00")]);
    expect(unionOf([one("08:00", "11:00")], [one("10:00", "12:00")])).toEqual([one("08:00", "12:00")]);
    expect(unionOf([one("08:00", "12:00")], [one("09:00", "10:00")])).toEqual([one("08:00", "12:00")]);
    expect(unionOf([one("08:00", "09:00"), one("11:00", "12:00")], [one("09:00", "11:00")])).toEqual([one("08:00", "12:00")]);
  });

  it("give the common instants for an intersection", () => {
    expect(intersectionOf([one("08:00", "11:00")], [one("10:00", "12:00")])).toEqual([one("10:00", "11:00")]);
    expect(intersectionOf([one("08:00", "10:00")], [one("10:00", "12:00")])).toEqual([]);
    expect(intersectionOf([one("08:00", "12:00")], [one("08:00", "09:00"), one("11:00", "13:00")])).toEqual([one("08:00", "09:00"), one("11:00", "12:00")]);
  });

  /** This function tells if a union and an intersection have the correct instants: each end of an interval, and the instant before it. */
  const correct = (union: typeof unionOf, intersection: typeof intersectionOf): boolean =>
    !fc.check(
      fc.property(sets, sets, (a, b) => {
        const ends = [...a, ...b].flatMap(({ from, to }) => [from - 1n, from, to - 1n, to]);
        const [either, common] = [union(a, b), intersection(a, b)];
        return ends.every((t) => has(either, t) === (has(a, t) || has(b, t)) && has(common, t) === (has(a, t) && has(b, t)));
      }),
      seeds("instants"),
    ).failed;

  it("have the instants of one or of the two sets", () => {
    expect(correct(unionOf, intersectionOf)).toBe(true);
    const keepsFirst = (a: TimeIntervals): TimeIntervals => a;
    const fillsGap = (a: TimeIntervals, b: TimeIntervals): TimeIntervals => {
      const all = unionOf(a, b);
      return all.slice(0, 1).map(({ from }) => ({ from, to: (all.at(-1) as TimeInterval).to }));
    };
    expect([correct(keepsFirst, intersectionOf), correct(fillsGap, intersectionOf), correct(unionOf, keepsFirst), correct(unionOf, unionOf)]).toEqual([false, false, false, false]);
  });

  it("move with a duration, and their intersection moves by the same duration", () => {
    const shift = equivariant<readonly [TimeIntervals, TimeIntervals], TimeIntervals, Duration>("a shift of the two sets", {
      param: durations,
      change: ([a, b], by) => [shiftIntervals(by, a), shiftIntervals(by, b)],
      map: (common, by) => shiftIntervals(by, common),
      equal: equalIntervals,
    });
    fc.assert(relationProperty(([a, b]) => intersectionOf(a, b), shift, fc.tuple(sets, sets)), seeds("move"));
  });

  it("are a list in order with a gap between two of them", () => {
    const [a, b, c] = [one("08:00", "09:00"), one("09:00", "10:00"), one("11:00", "12:00")];
    expect([[], [a], [a, c], [b, c]].map(isTimeIntervals)).toEqual([true, true, true, true]);
    expect([[a, b], [c, a], [a, a], [{ from: a.to, to: a.from }], [{ from: a.from, to: a.from }]].map(isTimeIntervals)).toEqual([false, false, false, false, false]);
    expect([undefined, [null], [{ from: 0, to: 1 }]].map((value) => TIME_INTERVALS.contains(value as never))).toEqual([false, false, false]);
    expect([equalIntervals([a], [a]), equalIntervals([a], [b]), equalIntervals([a], [a, c])]).toEqual([true, false, false]);
  });

  it("have a text with their instants", () => {
    expect(TIME_INTERVALS.show([one("08:00", "09:00")])).toBe("{[2026-12-03T08:00:00Z, 2026-12-03T09:00:00Z)}");
  });
});
