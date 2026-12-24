import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ethernetWireTime } from "./ring.ts";
import { LINE_CODES, frameErrorChance, frameSymbols, negotiateLink, propagationTime, type LineCode, type LinkEnd, type LinkMode } from "./wire.ts";

const codes = Object.entries(LINE_CODES) as Array<[string, LineCode]>;

describe("the line codes", () => {
  it.each(codes)("%s carries its rate: lanes, symbols and bits agree", (_, line) => {
    // exact, with whole numbers: rate × 8 × symbols = lanes × symbol rate × bits
    expect(BigInt(line.rate) * 8n * BigInt(line.symbols)).toBe(BigInt(line.lanes) * BigInt(line.symbolRate) * BigInt(line.bits));
  });

  it("have the symbol rates of the standard", () => {
    expect(LINE_CODES["10GBASE-R"].symbolRate).toBe(10_312_500_000);
    expect(LINE_CODES["25GBASE-R"].symbolRate).toBe(25_781_250_000);
    expect(LINE_CODES["40GBASE-R4"].symbolRate).toBe(10_312_500_000);
    expect(LINE_CODES["100GBASE-R4"].symbolRate).toBe(25_781_250_000);
  });

  it("give the symbols of a frame, and a short frame gets padding", () => {
    expect(frameSymbols(60, LINE_CODES["1000BASE-T"])).toBe(84 * 4 / 4);
    expect(frameSymbols(60, LINE_CODES["100BASE-TX"])).toBe(840);
    expect(frameSymbols(0, LINE_CODES["100BASE-TX"])).toBe(840);
    expect(frameSymbols(1514, LINE_CODES["1000BASE-X"])).toBe(15_380);
  });

  it("agree with the time of the frame: the symbols take that time, less than one symbol apart", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 9216 }), fc.constantFrom(...codes), (length, [, line]) => {
        const time = (frameSymbols(length, line) / line.symbolRate) * 1e9;
        // one rounding up to a symbol, and one rounding up to a nanosecond
        expect(Math.abs(time - ethernetWireTime(length, line.rate))).toBeLessThan(1e9 / line.symbolRate + 1);
      }),
      { seed: 157 },
    );
  });
});

describe("the time on a cable", () => {
  it("is the length over the speed of the signal, rounded up", () => {
    expect(propagationTime(100, 0.68)).toBe(491);
    expect(propagationTime(299_792.458, 1)).toBe(1_000_000);
    expect(propagationTime(0, 0.5)).toBe(0);
  });

  it("refuses a length or a velocity that is not one", () => {
    for (const metres of [-1, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => propagationTime(metres, 0.7)).toThrow("not a length");
    for (const velocity of [0, -0.1, 1.1, Number.NaN]) expect(() => propagationTime(1, velocity)).toThrow("not a share");
  });
});

describe("the errors of the line", () => {
  it("give the chance that the check of a frame fails", () => {
    expect(frameErrorChance(1514, 0)).toBe(0);
    expect(frameErrorChance(1514, 1)).toBe(1);
    // 12,144 bits at 1 wrong bit in 10^12
    expect(frameErrorChance(1514, 1e-12)).toBeCloseTo(1.2144e-8, 14);
    // the short frame has the padding
    expect(frameErrorChance(1, 1e-3)).toBe(frameErrorChance(60, 1e-3));
    expect(() => frameErrorChance(60, 2)).toThrow("not a chance");
  });

  it("agree with the direct product of the good bits", () => {
    expect(frameErrorChance(60, 0.01)).toBeCloseTo(1 - 0.99 ** 512, 12);
  });
});

const speeds = [10, 100, 1000] as const;
const mode = fc.record({ speed: fc.constantFrom(...speeds), duplex: fc.constantFrom("full" as const, "half" as const) });
const end: fc.Arbitrary<LinkEnd> = fc.oneof(
  fc.array(mode, { minLength: 1, maxLength: 6 }).map((modes): LinkEnd => ({ auto: true, modes })),
  mode.map((fixed): LinkEnd => ({ auto: false, ...fixed })),
);
const ALL: readonly LinkMode[] = speeds.flatMap((speed) => [{ speed, duplex: "half" as const }, { speed, duplex: "full" as const }]);
const auto: LinkEnd = { auto: true, modes: ALL };

describe("the negotiation of a link", () => {
  it("takes the highest common mode", () => {
    expect(negotiateLink(auto, auto)).toEqual({ up: true, speed: 1000, a: "full", b: "full", mismatch: false, why: "negotiated" });
    expect(negotiateLink(auto, { auto: true, modes: ALL.filter((each) => each.speed < 1000) })).toMatchObject({ speed: 100, a: "full" });
    expect(negotiateLink({ auto: true, modes: [ALL[0]!] }, { auto: true, modes: [ALL[3]!] })).toEqual({ up: false, why: "no common mode" });
  });

  it("gives a mismatch when one end is fixed at full duplex", () => {
    expect(negotiateLink(auto, { auto: false, speed: 100, duplex: "full" })).toEqual({ up: true, speed: 100, a: "half", b: "full", mismatch: true, why: "sensed" });
    expect(negotiateLink(auto, { auto: false, speed: 100, duplex: "half" })).toMatchObject({ mismatch: false });
  });

  it("is down for two fixed speeds, and for a fixed 1000BASE-T", () => {
    expect(negotiateLink({ auto: false, speed: 10, duplex: "full" }, { auto: false, speed: 100, duplex: "full" })).toEqual({ up: false, why: "two speeds" });
    expect(negotiateLink(auto, { auto: false, speed: 1000, duplex: "full" })).toEqual({ up: false, why: "the speed needs a negotiation" });
    expect(negotiateLink({ auto: true, modes: [ALL[5]!] }, { auto: false, speed: 100, duplex: "full" })).toEqual({ up: false, why: "no common mode" });
  });

  it("compares nothing between two fixed ends of one speed", () => {
    expect(negotiateLink({ auto: false, speed: 100, duplex: "full" }, { auto: false, speed: 100, duplex: "half" })).toMatchObject({ up: true, mismatch: true, why: "fixed" });
  });

  it("refuses an end with no mode", () => {
    expect(() => negotiateLink(auto, { auto: true, modes: [] })).toThrow("offers no mode");
  });

  it("gives the same link from the two sides, and a speed that the two ends have", () => {
    fc.assert(
      fc.property(end, end, (a, b) => {
        const one = negotiateLink(a, b);
        const other = negotiateLink(b, a);
        expect(other).toEqual(one.up ? { ...one, a: one.b, b: one.a } : one);
        if (!one.up) return;
        expect(one.mismatch).toBe(one.a !== one.b);
        for (const each of [a, b]) expect((each.auto ? each.modes : [each]).some((has) => has.speed === one.speed)).toBe(true);
      }),
      { seed: 28 },
    );
  });
});
