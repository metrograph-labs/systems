import { describe, expect, it } from "vitest";
import * as structure from "./structure.ts";

// The laws of a structure are in `structure.test.ts`. A reader of the catalog also uses the names, the signs and the claims, thus the
// tests here compare each of them with a literal.

const { AMOUNTS, AMOUNT_JSON, AMOUNT_MUL, AMOUNT_TO_DIMENSION, AMOUNT_TYPE, DIMENSIONS, DIMENSION_MUL, DIMENSION_TEXT, DIMENSION_TYPE } = structure;
const { NAMED_DIMENSIONS, TYPES, WRITTEN_TIMES, WRITTEN_TIME_ADD, WRITTEN_TIME_JSON, WRITTEN_TIME_TO_AMOUNT, WRITTEN_TIME_TYPE, amountsOf } = structure;

/** An operation without its function. */
const sign = ({ name, symbol, arity }: { readonly name: string; readonly symbol: string; readonly arity: number }): string => `${name} ${symbol} ${arity}`;

/** This function gives the names of the claims that are true. */
const claimed = (claims: object): string =>
  Object.entries(claims)
    .filter(([, value]) => value === true)
    .map(([name]) => name)
    .join(" ");

const GROUP = "closed associative commutative leftIdentity rightIdentity inverseClosed leftInverse rightInverse";
const CODEC = "encodesToJson decodesBack refusesForeign";

describe("the type of the amounts of one dimension", () => {
  const speed = amountsOf("m/s", "speed");
  const [group, lattice, scale] = speed.structures;

  it("has the names of its domain", () => {
    expect([speed.name, speed.domain.name, speed.domain.description, speed.domain.exact]).toEqual([
      "speed in m/s",
      "speed in m/s",
      "the exact amounts in m/s",
      true,
    ]);
    expect(amountsOf("m/s").name).toBe("amount in m/s");
    expect(speed.maps).toEqual([]);
  });

  it("has a group, an order and a scale, with their claims", () => {
    expect([group.level, group.name, sign(group.op), sign(group.identity), sign(group.inverse), claimed(group.claims)]).toEqual([
      "group",
      "speed in m/s (+)",
      "add + 2",
      "zero 0 0",
      "negate - 1",
      GROUP,
    ]);
    expect([lattice.level, lattice.name, sign(lattice.leq), claimed(lattice.claims)]).toEqual([
      "lattice",
      "speed in m/s (min, max)",
      "leq ≤ 2",
      "reflexive antisymmetric transitive total meetAgrees joinAgrees meetAbsorbs joinAbsorbs distributive",
    ]);
    expect([lattice.meet, lattice.join].map((one) => [one.level, one.name, sign(one.op), claimed(one.claims)])).toEqual([
      ["semigroup", "speed in m/s (min)", "min ∧ 2", "closed associative commutative idempotent"],
      ["semigroup", "speed in m/s (max)", "max ∨ 2", "closed associative commutative idempotent"],
    ]);
    expect([scale.level, scale.name, sign(scale.act), claimed(scale.claims)]).toEqual([
      "action",
      "Q (×) on speed in m/s",
      "scale • 2",
      "actionClosed actionIdentity actionAssociative actionDistributive",
    ]);
  });

  it("refuses a unit that is not normal", () => {
    expect(() => amountsOf("min")).toThrow(/^min is not a normal unit: normalUnit gives the normal unit of a unit$/);
  });

  it("has a JSON that names the reason of each refusal", () => {
    const [json] = speed.codecs;
    expect([json.level, json.name, sign(json.encode), sign(json.decode), claimed(json.claims)]).toEqual([
      "codec",
      "speed in m/s as JSON",
      "encode encode 1",
      "decode decode 1",
      CODEC,
    ]);
    const form = "an amount has the field value, a text n/d in lowest terms, the field unit, and no other field";
    const unit = (text: string): string => `${text} is not a unit of the domain speed in m/s`;
    expect(json.foreign.map((value) => [value, json.decode.apply(value)])).toEqual([
      [null, { tag: "err", error: form }],
      ["7/2 s", { tag: "err", error: form }],
      [[], { tag: "err", error: form }],
      [{}, { tag: "err", error: form }],
      [{ value: 3.5, unit: "m/s" }, { tag: "err", error: form }],
      [{ value: "2/4", unit: "m/s" }, { tag: "err", error: form }],
      [{ value: "1" }, { tag: "err", error: form }],
      [{ value: "1", unit: "m" }, { tag: "err", error: unit("m") }],
      [{ value: "1", unit: " m/s" }, { tag: "err", error: unit(" m/s") }],
      [{ value: "1", unit: "m/s", note: "" }, { tag: "err", error: form }],
    ]);
    // a length has a different unit for the refusal, because m is its own unit
    expect(amountsOf("m").codecs[0].foreign[7]).toEqual({ value: "1", unit: "s" });
    // two fields with a wrong name
    expect(json.decode.apply({ value: "1", size: "m/s" })).toEqual({ tag: "err", error: form });
  });
});

describe("the dimensions", () => {
  it("have these names", () => {
    expect(NAMED_DIMENSIONS.map(([name, dimension]) => `${name}: ${dimension}`)).toEqual([
      "time: s",
      "length: m",
      "mass: g",
      "temperature: K",
      "data: bit",
      "ratio: ratio",
      "frequency: /s",
      "transfer-rate: {transfer}/s",
      "data-rate: bit/s",
      "speed: m/s",
      "area: m^2",
      "volume: m^3",
      "energy: m^2·g/s^2",
      "power: m^2·g/s^3",
      "current: A",
      "voltage: m^2·g/(s^3·A)",
      "charge: s·A",
      "resistance: m^2·g/(s^3·A^2)",
      "specific-power: m^2/s^3",
      "specific-volume-rate: m^3/(s·g)",
      "US dollar: USD",
      "euro: EUR",
      "pound sterling: GBP",
      "Swiss franc: CHF",
      "Swedish krona: SEK",
      "yen: JPY",
    ]);
  });

  it("have a group and a text", () => {
    expect([DIMENSIONS.name, DIMENSIONS.description, DIMENSIONS.exact]).toEqual([
      "Dimension",
      "the dimensions of the amounts, each as the text of its normal unit",
      true,
    ]);
    const { level, name, op, identity, inverse, claims } = DIMENSION_MUL;
    expect([level, name, sign(op), sign(identity), identity.value, sign(inverse), claimed(claims)]).toEqual([
      "group",
      "Dimension (×)",
      "mul × 2",
      "plain number 1 0",
      "ratio",
      "invert ⁻¹ 1",
      GROUP,
    ]);
    const text = DIMENSION_TEXT;
    expect([text.level, text.name, sign(text.encode), sign(text.decode), claimed(text.claims)]).toEqual([
      "codec",
      "Dimension as text",
      "encode encode 1",
      "decode decode 1",
      CODEC,
    ]);
  });

  it("refuse these texts, with one reason", () => {
    const foreign = ["", "min", "m·s", "s^1", "s^0", "s^-1", "s·s", "m/m", "/s/s", "/(s)", "ratio/s", "s·ratio", " s", "{of 1RM}", "dB", "degC", "toString"];
    expect(DIMENSION_TEXT.foreign).toEqual([...foreign, 1, null]);
    for (const value of DIMENSION_TEXT.foreign) {
      expect(DIMENSION_TEXT.decode.apply(value)).toEqual({ tag: "err", error: "a dimension is the text of a normal unit" });
    }
  });
});

describe("all amounts", () => {
  it("have a product and a map to the dimensions", () => {
    expect([AMOUNTS.name, AMOUNTS.description, AMOUNTS.exact]).toEqual(["Amount", "the exact amounts of all dimensions, each in its normal unit", true]);
    const { level, name, op, identity, claims } = AMOUNT_MUL;
    expect([level, name, sign(op), sign(identity), claimed(claims)]).toEqual([
      "monoid",
      "Amount (×)",
      "mul × 2",
      "one 1 0",
      "closed associative commutative leftIdentity rightIdentity",
    ]);
    const map = AMOUNT_TO_DIMENSION;
    expect([map.level, map.name, sign(map.map), claimed(map.claims)]).toEqual([
      "homomorphism",
      "Amount → Dimension",
      "dimension dim 1",
      "mapClosed keepsOperations keepsIdentities",
    ]);
  });

  it("refuse each of these records", () => {
    expect(AMOUNT_JSON.name).toBe("Amount as JSON");
    expect(AMOUNT_JSON.foreign.slice(4)).toEqual([
      { value: 3.5, unit: "s" },
      { value: "2/4", unit: "s" },
      { value: "1" },
      { value: "1", unit: "min" },
      { value: "1", unit: "m·s" },
      { value: "1", unit: "s", note: "" },
    ]);
  });
});

describe("the written times", () => {
  it("have a sum with no order, and a map to the seconds", () => {
    expect([WRITTEN_TIMES.name, WRITTEN_TIMES.description, WRITTEN_TIMES.exact]).toEqual([
      "written time",
      "the exact times, each in the unit that a document has",
      true,
    ]);
    const { level, name, op, claims, refuted } = WRITTEN_TIME_ADD;
    expect([level, name, sign(op), claimed(claims)]).toEqual(["semigroup", "written time (+)", "add + 2", "closed associative"]);
    expect(refuted.map(({ law, note }) => [law, note])).toEqual([["commutative", "the sum has the unit of the first time: 90 min against 3/2 h"]]);
    const [half, hour] = refuted[0].arguments;
    expect(WRITTEN_TIMES.show(op.apply(half, hour))).toBe("90 min");
    expect(WRITTEN_TIMES.show(op.apply(hour, half))).toBe("3/2 h");
    const map = WRITTEN_TIME_TO_AMOUNT;
    expect([map.level, map.name, sign(map.map), claimed(map.claims)]).toEqual([
      "homomorphism",
      "written time → time in s",
      "normal form norm 1",
      "mapClosed keepsOperations",
    ]);
  });

  it("refuse each of these records, and take each unit of time but the jiffy", () => {
    expect(WRITTEN_TIME_JSON.foreign.slice(4)).toEqual([
      { value: 3.5, unit: "min" },
      { value: "1", unit: "minutes" },
      { value: "1", unit: "m" },
      { value: "1", unit: "jiffy" },
    ]);
    const value = { n: 1n, d: 1n };
    for (const unit of ["ns", "us", "ms", "s", "min", "h", "d", "wk", "mo", "yr"]) expect(WRITTEN_TIMES.contains({ value, unit }), unit).toBe(true);
    for (const unit of ["jiffy", "minutes", "m", "dB", "furlong", "s^2"]) expect(WRITTEN_TIMES.contains({ value, unit }), unit).toBe(false);
  });
});

describe("the catalog", () => {
  it("has one type for each named dimension, then the three types of the package", () => {
    expect(TYPES.map((type) => type.name)).toEqual([
      ...NAMED_DIMENSIONS.map(([name, dimension]) => `${name} in ${dimension}`),
      "Amount",
      "Dimension",
      "written time",
    ]);
  });

  it("has the parts of each type of the package", () => {
    const parts = [AMOUNT_TYPE, DIMENSION_TYPE, WRITTEN_TIME_TYPE].map((type) => [type.domain, [...type.codecs], [...type.structures], [...type.maps]]);
    expect(parts).toEqual([
      [AMOUNTS, [AMOUNT_JSON], [AMOUNT_MUL], [AMOUNT_TO_DIMENSION]],
      [DIMENSIONS, [DIMENSION_TEXT], [DIMENSION_MUL], []],
      [WRITTEN_TIMES, [WRITTEN_TIME_JSON], [WRITTEN_TIME_ADD], [WRITTEN_TIME_TO_AMOUNT]],
    ]);
  });
});
