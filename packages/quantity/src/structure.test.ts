import { readFileSync } from "node:fs";
import * as rationals from "@mark1russell7/rational";
import { deriveSeed, random } from "@mark1russell7/rigor-generators";
import { equivariant, invariant, relationProperty } from "@mark1russell7/rigor-testkit/metamorphic";
import type { AnyStructure } from "@mark1russell7/structures/catalog";
import { checkClaims, checkPackage } from "@mark1russell7/structures/catalog";
import { lawFailures } from "@mark1russell7/structures/laws";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ATOMS, KIND_NAMES, add, convertExact, convertible, kindOf, multiply, parseUnit, quantity } from "./index.ts";
import type { Amount } from "./structure.ts";
import {
  AMOUNTS,
  AMOUNT_MUL,
  AMOUNT_TO_DIMENSION,
  DIMENSIONS,
  DIMENSION_MUL,
  DIMENSION_TEXT,
  NAMED_DIMENSIONS,
  TYPES,
  WRITTEN_TIMES,
  WRITTEN_TIME_ADD,
  WRITTEN_TIME_TO_AMOUNT,
  WRITTEN_TIME_TYPE,
  addAmounts,
  amountOf,
  amountsOf,
  compareAmounts,
  invertDimension,
  isDimension,
  multiplyAmounts,
  multiplyDimensions,
  normalUnit,
  quantityOf,
  scaleAmount,
} from "./structure.ts";

const SEED = 20261229;
/** The run of the law checks of `@mark1russell7/structures`. Each law gets its own seed from this seed, its path and its name. */
const LAW_RUN = { seed: SEED, samples: 200 };
const MANIFEST = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as Parameters<typeof checkPackage>[0];
/** This function gives the names of the claimed laws that fail, in a structure and in its parts. */
const failedLaws = (structure: AnyStructure): readonly string[] => lawFailures(checkClaims(structure, LAW_RUN)).map(({ law }) => law);
const seeds = (label: string): { seed: number; numRuns: number } => ({ seed: deriveSeed(SEED, label), numRuns: 300 });
const { rational, toString: textOf } = rationals;
const amount = (n: bigint, d: bigint, unit: string): Amount => ({ value: rational(n, d), unit });
const show = ({ value, unit }: Amount): string => `${textOf(value)} ${unit}`;

/** The plain units: no level, no jiffy and no offset. A quantity in them has an exact amount with the same zero. */
const PLAIN = ATOMS.filter((a) => a.log === undefined && a.param === undefined && a.offset === undefined).map((a) => a.symbol);
const dimensions = fc.integer({ min: 0 }).map((seed) => DIMENSIONS.sample(random(seed)));
const amountsIn = (unit: string): fc.Arbitrary<Amount> => fc.integer({ min: 0 }).map((seed) => amountsOf(unit).domain.sample(random(seed)));
/** A unit as a person writes it: up to three factors, each with a count or a power. */
const spelledUnits = fc
  .array(
    fc.record({
      atom: fc.constantFrom(...PLAIN, ""),
      name: fc.constantFrom("", "", "{rep}", "{1RM}", "{constructor}", "{of 1RM}"),
      power: fc.integer({ min: 1, max: 3 }),
      below: fc.boolean(),
    }),
    { minLength: 1, maxLength: 3 },
  )
  .map((factors) => {
    const side = (below: boolean): string =>
      factors
        .filter((factor) => factor.below === below && factor.atom + factor.name !== "")
        .map(({ atom, name, power }) => `${atom}${name}${power === 1 ? "" : `^${power}`}`)
        .join("·");
    return side(true) === "" ? side(false) || "s" : `${side(false)}/(${side(true)})`;
  });

describe("the laws of the entry /structure", () => {
  it.each(TYPES.map((type) => [type.name, type] as const))("%s has each law that it claims", (_, type) => {
    expect(checkPackage(MANIFEST, { TYPES: [type] }, LAW_RUN).problems).toEqual([]);
  });

  it("has one type for each named dimension, and all their names are different", () => {
    expect(new Set(TYPES.map((type) => type.name)).size).toBe(TYPES.length);
    expect(TYPES).toHaveLength(NAMED_DIMENSIONS.length + 3);
    const kinds = NAMED_DIMENSIONS.map(([, dimension]) => kindOf(dimension));
    // a count is a ratio as an amount, a level has no amount, and money is a kind of each currency
    const left = KIND_NAMES.filter((kind) => !kinds.includes(kind));
    expect(left).toEqual(["count", "level", "money-rate", "energy-price"]);
    const currencies = ATOMS.filter((a) => a.vector.money !== undefined).map((a) => a.symbol);
    expect(NAMED_DIMENSIONS.map(([, dimension]) => dimension).filter((unit) => kindOf(unit) === "money")).toEqual(currencies);
  });
});

describe("a wrong operation breaks its law", () => {
  const type = amountsOf("s", "time");
  const [group, lattice, scale] = type.structures;
  const [json] = type.codecs;
  const [one, two] = [amount(1n, 1n, "s"), amount(2n, 1n, "s")];
  const minus = (a: Amount, b: Amount): Amount => addAmounts(a, scaleAmount(rational(-1n), b));
  const withOp = <S extends { readonly op: object }>(structure: S, apply: (a: Amount, b: Amount) => Amount): S => ({ ...structure, op: { ...structure.op, apply } });

  const cases: ReadonlyArray<readonly [law: string, fault: string, structure: object]> = [
    ["closed", "a sum in minutes", withOp(group, (a, b) => ({ ...addAmounts(a, b), unit: "min" }))],
    ["closed", "a sum that is not in lowest terms", withOp(group, (a, b) => ({ value: { n: a.value.n * b.value.d + b.value.n * a.value.d, d: a.value.d * b.value.d }, unit: "s" }))],
    ["associative", "a difference", withOp(group, minus)],
    ["commutative", "a difference", withOp(group, minus)],
    ["leftIdentity", "a difference", withOp(group, minus)],
    ["rightIdentity", "an identity of 1 s", { ...group, identity: { ...group.identity, value: one } }],
    ["inverseClosed", "an inverse in minutes", { ...group, inverse: { ...group.inverse, apply: (a: Amount) => ({ ...a, unit: "min" }) } }],
    ["leftInverse", "an inverse that keeps the sign", { ...group, inverse: { ...group.inverse, apply: (a: Amount) => a } }],
    ["rightInverse", "an inverse that keeps the sign", { ...group, inverse: { ...group.inverse, apply: (a: Amount) => a } }],
    ["reflexive", "a strict order", { ...lattice, leq: { ...lattice.leq, apply: (a: Amount, b: Amount) => compareAmounts(a, b) < 0 } }],
    ["antisymmetric", "an order of the sizes", { ...lattice, leq: { ...lattice.leq, apply: (a: Amount, b: Amount) => a.value.n ** 2n <= b.value.n ** 2n } }],
    ["transitive", "an order with a tolerance", { ...lattice, leq: { ...lattice.leq, apply: (a: Amount, b: Amount) => Number(a.value.n % 7n) - Number(b.value.n % 7n) < 2 } }],
    ["total", "an order of equal amounts only", { ...lattice, leq: { ...lattice.leq, apply: (a: Amount, b: Amount) => compareAmounts(a, b) === 0 } }],
    ["meetAgrees", "the greatest as the least", { ...lattice, meet: lattice.join }],
    ["joinAgrees", "the least as the greatest", { ...lattice, join: lattice.meet }],
    ["meetAbsorbs", "a sum as the greatest", { ...lattice, join: withOp(lattice.join, addAmounts) }],
    ["joinAbsorbs", "a sum as the least", { ...lattice, meet: withOp(lattice.meet, addAmounts) }],
    ["distributive", "a sum as the greatest", { ...lattice, join: withOp(lattice.join, addAmounts) }],
    ["idempotent", "a sum as the greatest", { ...lattice, join: withOp(lattice.join, addAmounts) }],
    ["actionClosed", "a scale into minutes", { ...scale, act: { ...scale.act, apply: (by: Amount["value"], a: Amount) => ({ ...scaleAmount(by, a), unit: "min" }) } }],
    ["actionIdentity", "a scale by twice the number", { ...scale, act: { ...scale.act, apply: (by: Amount["value"], a: Amount) => scaleAmount(rationals.add(by, by), a) } }],
    ["actionAssociative", "a scale by twice the number", { ...scale, act: { ...scale.act, apply: (by: Amount["value"], a: Amount) => scaleAmount(rationals.add(by, by), a) } }],
    ["actionDistributive", "a scale that adds 1 s", { ...scale, act: { ...scale.act, apply: (by: Amount["value"], a: Amount) => addAmounts(scaleAmount(by, a), one) } }],
    ["encodesToJson", "a value that is not JSON", { ...json, encode: { ...json.encode, apply: () => ({ value: undefined, unit: "s" }) } }],
    ["decodesBack", "a value as a double", { ...json, encode: { ...json.encode, apply: ({ value, unit }: Amount) => ({ value: String(rationals.toNumber(value)), unit }) } }],
    ["refusesForeign", "a decoder that reads each value", { ...json, decode: { ...json.decode, apply: () => ({ tag: "ok", value: two }) } }],
    ["commutative", "a product with the unit of the first", { ...AMOUNT_MUL, op: { ...AMOUNT_MUL.op, apply: (a: Amount, b: Amount) => ({ ...multiplyAmounts(a, b), unit: a.unit }) } }],
    ["keepsOperations", "a product with the unit of the first", { ...AMOUNT_TO_DIMENSION, source: { ...AMOUNT_MUL, op: { ...AMOUNT_MUL.op, apply: (a: Amount, b: Amount) => ({ ...multiplyAmounts(a, b), unit: a.unit }) } } }],
    ["keepsIdentities", "a map to the inverse, with 1 s as one", { ...AMOUNT_TO_DIMENSION, source: { ...AMOUNT_MUL, identity: { ...AMOUNT_MUL.identity, value: one } } }],
    ["mapClosed", "a map to a unit that is not normal", { ...AMOUNT_TO_DIMENSION, map: { ...AMOUNT_TO_DIMENSION.map, apply: () => "min" } }],
    ["commutative", "a product of dimensions that joins the texts", { ...DIMENSION_MUL, op: { ...DIMENSION_MUL.op, apply: (a: string, b: string) => `${a}·${b}` } }],
    ["leftInverse", "an inverse of a dimension that keeps the signs", { ...DIMENSION_MUL, inverse: { ...DIMENSION_MUL.inverse, apply: (a: string) => a } }],
    ["keepsOperations", "a normal form with no factor", { ...WRITTEN_TIME_TO_AMOUNT, map: { ...WRITTEN_TIME_TO_AMOUNT.map, apply: ({ value }: Amount) => ({ value, unit: "s" }) } }],
  ];

  it.each(cases)("%s: %s", (law, _, structure) => {
    expect(failedLaws(structure as AnyStructure)).toContain(law);
  });

  it.each([
    ["sampleIsMember", "a domain with a sampler of minutes", { sample: () => amount(1n, 1n, "min") }],
    ["equalsItself", "an equality of objects that is never true", { equals: () => false }],
    ["showAgrees", "a text with no value", { show: () => "an amount" }],
  ] as const)("%s: %s", (law, _, fault) => {
    const domain = { ...type.domain, ...fault };
    const wrong = { ...type, domain, codecs: [{ ...json, carrier: domain }], structures: [{ ...group, carrier: domain }] };
    const failed = lawFailures(checkPackage(MANIFEST, { TYPES: [wrong] }, LAW_RUN).reports);
    expect(failed.map((report) => `${report.path}: ${report.law}`)).toContain(`${type.name}/domain: ${law}`);
  });

  it("finds a refutation of a law that holds", () => {
    const sum = { ...WRITTEN_TIME_ADD, op: { ...WRITTEN_TIME_ADD.op, apply: (a: Amount, b: Amount) => addAmounts(WRITTEN_TIME_TO_AMOUNT.map.apply(a), WRITTEN_TIME_TO_AMOUNT.map.apply(b)) } };
    expect(checkPackage(MANIFEST, { TYPES: [{ ...WRITTEN_TIME_TYPE, structures: [sum] }] }, LAW_RUN).problems).toEqual(["written time (+): the refutation of commutative holds"]);
  });

  it("names each claimed law of the entry in the cases above, or has the same check in another structure", () => {
    const claimed = new Set<string>(TYPES.flatMap((t) => [...t.codecs, ...t.structures, ...t.maps].flatMap((s) => Object.keys(s.claims))));
    const shown = new Set(cases.map(([law]) => law));
    expect([...claimed].filter((law) => !shown.has(law))).toEqual([]);
  });
});

describe("the normal unit", () => {
  it.each([
    ["min", "s"],
    ["kWh", "m^2·g/s^2"],
    ["Hz", "/s"],
    ["%", "ratio"],
    ["%{1RM}", "ratio{1RM}"],
    ["count", "ratio"],
    ["GT/s", "{transfer}/s"],
    ["bpm", "{beat}/s"],
    ["USD/mo", "USD/s"],
    ["USD/kWh", "s^2·USD/(m^2·g)"],
    ["uSv/h", "Sv/s"],
    ["nW/(cm^2·sr)", "g/(s^3·sr)"],
    ["degF", "K"],
    ["ms/s", "ratio"],
    ["{core}·ms/{request}", "s·{core}/{request}"],
    ["{constructor}/s", "{constructor}/s"],
  ])("of %s is %s", (unit, normal) => {
    expect(normalUnit(unit)).toBe(normal);
  });

  it("is one text for two units exactly when they convert to each other", () => {
    fc.assert(
      fc.property(spelledUnits, spelledUnits, (a, b) => (normalUnit(a) === normalUnit(b)) === convertible(a, b)),
      seeds("convertible"),
    );
    for (const a of PLAIN) for (const b of PLAIN) expect(normalUnit(a) === normalUnit(b), `${a} and ${b}`).toBe(convertible(a, b));
  });

  it("is a canonical unit with the size of one base unit, and it is its own normal unit", () => {
    fc.assert(
      fc.property(spelledUnits, (unit) => {
        const normal = normalUnit(unit);
        const parsed = parseUnit(normal);
        expect([parsed.symbol, normalUnit(normal), isDimension(normal), textOf(parsed.factor)]).toEqual([normal, normal, true, "1"]);
      }),
      seeds("normal"),
    );
  });

  it("has the product of the units as the product of the dimensions, in the limits of a unit", () => {
    fc.assert(
      fc.property(fc.constantFrom(...PLAIN), fc.constantFrom(...PLAIN), (a, b) => {
        const product = multiply(quantity(3, a), quantity(5, b));
        expect(amountOf(product)).toEqual(multiplyAmounts(amountOf(quantity(3, a)), amountOf(quantity(5, b))));
      }),
      seeds("product"),
    );
    expect(multiplyDimensions("s^50", "s^49")).toBe("s^99");
    // above the limit, a dimension would be no unit, thus no function could make a quantity of the amount
    expect(() => multiplyDimensions("s^99", "s^99")).toThrow("the dimension s^198 is above the limit of 99 exponents or 256 characters");
    expect([isDimension("s^99"), isDimension("s^198"), isDimension(`s^${"9".repeat(100_000)}`)]).toEqual([true, false, false]);
  });

  it("refuses a level, and a unit that is not normal", () => {
    expect(() => normalUnit("dBA")).toThrow("a level has no exact amount");
    expect(() => amountsOf("min")).toThrow("min is not a normal unit");
    expect(() => multiplyDimensions("min", "s")).toThrow("min is not a normal unit: normalUnit gives the normal unit of a unit");
    expect(() => invertDimension("m·s")).toThrow("is not a normal unit");
  });
});

describe("the sum and the order of one dimension", () => {
  it("give an error for an amount of a different dimension", () => {
    const [time, length] = [amountOf(quantity(1, "min")), amountOf(quantity(1, "km"))];
    expect(() => addAmounts(time, length)).toThrow("cannot add s and m: they are two dimensions");
    expect(() => compareAmounts(time, length)).toThrow("cannot compare s and m: they are two dimensions");
    expect(() => quantityOf(time, "km")).toThrow("cannot convert s and m: they are two dimensions");
    expect(() => addAmounts(amountOf(quantity(1, "USD")), amountOf(quantity(1, "EUR")))).toThrow("two dimensions");
    const [group, lattice, action] = amountsOf("s").structures;
    // two lengths are of one dimension, and the group of the times refuses them too
    const outside = "an amount in m is not in the domain amount in s";
    for (const call of [
      () => group.op.apply(time, length),
      () => group.op.apply(length, length),
      () => group.inverse.apply(length),
      () => lattice.leq.apply(length, length),
      () => lattice.meet.op.apply(length, length),
      () => lattice.join.op.apply(length, time),
      () => action.act.apply(rational(2n), length),
    ]) {
      expect(call).toThrow(outside);
    }
    fc.assert(
      fc.property(dimensions, dimensions, (a, b) => {
        const sum = (): Amount => addAmounts(amount(1n, 1n, a), amount(1n, 1n, b));
        if (a === b) expect(sum()).toEqual(amount(2n, 1n, a));
        else expect(sum).toThrow("two dimensions");
      }),
      seeds("two dimensions"),
    );
  });

  it("does not change when a person writes an amount in another unit", () => {
    const written = fc.integer({ min: 0 }).map((seed) => WRITTEN_TIMES.sample(random(seed)));
    const inUnit = invariant<readonly [Amount, Amount], Amount, string>("another unit", {
      param: fc.constantFrom("ns", "us", "ms", "s", "min", "h", "d", "wk", "mo", "yr"),
      change: ([{ value, unit }, other], to) => [{ value: convertExact(value, unit, to), unit: to }, other],
      equal: (a, b) => show(a) === show(b),
    });
    const total = ([time, other]: readonly [Amount, Amount]): Amount => addAmounts(WRITTEN_TIME_TO_AMOUNT.map.apply(time), other);
    fc.assert(relationProperty(total, inUnit, fc.tuple(written, amountsIn("s"))), seeds("another unit"));
  });

  it("moves by the same amount as one of the two amounts", () => {
    const pairs = fc.tuple(amountsIn("s"), amountsIn("s"));
    const shift = equivariant<readonly [Amount, Amount], Amount, Amount>("a shift of the second amount", {
      param: amountsIn("s"),
      change: ([a, b], by) => [a, addAmounts(b, by)],
      map: (total, by) => addAmounts(total, by),
      equal: (a, b) => show(a) === show(b),
    });
    fc.assert(relationProperty(([a, b]) => addAmounts(a, b), shift, pairs), seeds("shift"));
  });

  it("is distributive under the product of two dimensions", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0 }), dimensions, dimensions, (seed, one, other) => {
        const draw = random(seed);
        const factor = amountsOf(one).domain.sample(draw);
        const [b, c] = [amountsOf(other).domain.sample(draw), amountsOf(other).domain.sample(draw)];
        expect(multiplyAmounts(factor, addAmounts(b, c))).toEqual(addAmounts(multiplyAmounts(factor, b), multiplyAmounts(factor, c)));
      }),
      seeds("distributive"),
    );
  });
});

describe("a quantity and its amount", () => {
  it("are the same amount in each unit, exactly", () => {
    expect(amountOf(quantity(90, "min"))).toEqual(amountOf(quantity(1.5, "h")));
    expect(show(amountOf(quantity(0.1, "USD")))).toBe("1/10 USD");
    expect(show(amountOf(quantity(20, "degC")))).toBe("5863/20 K");
    expect(quantityOf(amountOf(quantity(20, "degC")), "degF")).toEqual(quantity(68, "degF"));
    expect(show(amountOf(quantity(5, "jiffy"), { hz: 250 }))).toBe("1/50 s");
    expect(() => amountOf(quantity(5, "jiffy"))).toThrow("depends on the kernel's HZ");
    expect(() => amountOf(quantity(5, "dB"))).toThrow("a level has no exact amount");
  });

  it("go there and back with no loss", () => {
    fc.assert(
      fc.property(fc.double({ noNaN: true, min: -1e12, max: 1e12 }), fc.constantFrom(...PLAIN), (value, unit) => {
        const written = quantity(value === 0 ? 0 : value, unit);
        expect(quantityOf(amountOf(written), unit)).toEqual(written);
      }),
      seeds("back"),
    );
  });

  it("refuse a value that is past the largest double", () => {
    expect(() => quantityOf(amount(10n ** 400n, 1n, "s"), "s")).toThrow(RangeError);
  });

  it("have the same sum: the function add is the sum of the written times, rounded to a double", () => {
    const times = fc.tuple(fc.double({ noNaN: true, min: -1e9, max: 1e9 }), fc.constantFrom("ms", "s", "min", "h", "d"));
    fc.assert(
      fc.property(times, times, ([a, unit], [b, other]) => {
        const exact = WRITTEN_TIME_ADD.op.apply({ value: rationals.fromNumber(a), unit }, { value: rationals.fromNumber(b), unit: other });
        expect(WRITTEN_TIMES.contains(exact)).toBe(true);
        const sum = add(quantity(a, unit), quantity(b, other));
        expect(sum.unit).toBe(exact.unit);
        expect(sum.value).toBe(rationals.toNumber(exact.value));
      }),
      seeds("written"),
    );
    // as documents, the two orders are different. As amounts, they are equal
    const [half, hour] = [quantity(30, "min"), quantity(1, "h")];
    expect([add(half, hour), add(hour, half)]).toEqual([quantity(90, "min"), quantity(1.5, "h")]);
    expect(amountOf(add(half, hour))).toEqual(amountOf(add(hour, half)));
  });
});

describe("the text of a dimension", () => {
  it("is refused when it is not the one normal text", () => {
    for (const text of DIMENSION_TEXT.foreign) expect(isDimension(text), String(text)).toBe(false);
    for (const [, dimension] of NAMED_DIMENSIONS) expect(isDimension(dimension), dimension).toBe(true);
  });

  it("has a normal atom for each name that stays apart", () => {
    for (const atom of ATOMS) if (atom.apart !== undefined) expect(isDimension(normalUnit(atom.symbol)), atom.symbol).toBe(true);
  });

  it("is the unit of each amount of the domain", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0 }), (seed) => isDimension(AMOUNTS.sample(random(seed)).unit)),
      seeds("unit"),
    );
  });
});
