import { describe, expect, it } from "vitest";
import { z } from "zod";
import { KINDS, kindOf, tryParseUnit, whyNotConvertible } from "./index.ts";
import type { Quantity } from "./index.ts";
import type { KindOrDerived } from "./schema.ts";
import { extentSchema, isQuantitySchema, quantitySchema, unitSchema } from "./schema.ts";

/** This type is the part of a JSON Schema that these tests read. */
interface Field {
  readonly type?: string;
  readonly description?: string;
  readonly examples?: readonly string[];
  readonly properties?: Readonly<Record<string, Field>>;
}

const jsonSchemaOf = (schema: z.ZodType): Field => z.toJSONSchema(schema) as Field;
const KIND_NAMES: readonly KindOrDerived[] = [...(Object.keys(KINDS) as KindOrDerived[]), "derived"];

describe("isQuantitySchema", () => {
  const mass = quantitySchema("mass");
  it.each<[string, z.ZodType]>([
    ["describe", mass.describe("the mass of a part")],
    ["meta", mass.meta({ title: "Mass" })],
    ["refine", mass.refine(({ value }) => value < 5)],
    ["superRefine and optional", mass.superRefine(() => undefined).optional()],
    ["describe of an extent", extentSchema("time").describe("the limit")],
    ["transform", mass.transform(({ value }) => value)],
    ["pipe", mass.pipe(z.custom<Quantity>())],
    ["catch", mass.catch({ value: 0, unit: "g" })],
  ])("knows the schema after %s", (_, schema) => {
    expect(isQuantitySchema(schema)).toBe(true);
  });

  it("knows the schema of a second copy of the package", async () => {
    const path = "./schema.ts?second-copy";
    const copy = (await import(path)) as typeof import("./schema.ts");
    expect(copy.quantitySchema).not.toBe(quantitySchema);
    expect(isQuantitySchema(copy.quantitySchema("mass"))).toBe(true);
  });

  it("is false for a schema of the same form", () => {
    expect(isQuantitySchema(z.strictObject({ value: z.number(), unit: z.string() }))).toBe(false);
    expect(isQuantitySchema(z.string().meta({ quantity: 3 }))).toBe(false);
  });
});

describe("the JSON Schema of a unit", () => {
  it("tells how to write a unit", () => {
    const unit = jsonSchemaOf(quantitySchema("money-rate")).properties?.["unit"];
    expect(unit?.type).toBe("string");
    expect(unit?.description).toMatch(/^The canonical spelling of a unit of the kind money-rate\./);
    expect(unit?.examples).toEqual(["USD/mo", "EUR/yr"]);
  });

  it.each(KIND_NAMES)("has examples that the field accepts: %s", (kind) => {
    const schema = unitSchema(kind);
    const { examples = [] } = jsonSchemaOf(schema);
    expect(examples.length).toBeGreaterThan(0);
    for (const unit of examples) {
      expect(schema.safeParse(unit).success, unit).toBe(true);
      expect(kindOf(unit)).toBe(kind);
    }
  });

  it("has only examples that convert to the unit of convertsTo", () => {
    for (const convertsTo of ["s", "s/{request}", "%", "jiffy"]) {
      const { examples = [] } = jsonSchemaOf(unitSchema(undefined, { convertsTo }));
      expect(examples).toContain(convertsTo);
      for (const unit of examples) expect(whyNotConvertible(unit, convertsTo)).toBeUndefined();
    }
  });
});

describe("the limits of an extent", () => {
  const schema = extentSchema("time", { nonnegative: true });
  it("refuse a negative limit, and accept no limit", () => {
    expect(schema.safeParse({ value: -1, unit: "s" }).success).toBe(false);
    expect(schema.safeParse({ value: 0, unit: "s" }).success).toBe(true);
    expect(schema.safeParse({ value: "infinite", unit: "s" }).success).toBe(true);
    expect(extentSchema("time", { positive: true }).safeParse({ value: 0, unit: "s" }).success).toBe(false);
    expect(extentSchema("time").safeParse({ value: -1, unit: "s" }).success).toBe(true);
  });
});

describe("an empty list of kinds", () => {
  it("is refused, because it names no kind", () => {
    for (const make of [() => unitSchema([]), () => quantitySchema([]), () => extentSchema([])]) expect(make).toThrow(RangeError);
  });
});

describe("the reason of a refused unit", () => {
  const messageOf = (unit: string): string | undefined => unitSchema("time").safeParse(unit).error?.issues[0]?.message;
  it.each([
    ["m^0", /exponent 0 measures nothing/],
    ["m^100", /limit is 99/],
    ["hours", /^hours is not a canonical unit; write h$/],
    ["kg", /^kg has the kind mass, and this field takes the kind time$/],
    ["", /^an empty unit$/],
  ])("is in the issue: %s", (unit, reason) => {
    expect(messageOf(unit)).toMatch(reason);
  });

  it("is in the reason of a pair", () => {
    expect(whyNotConvertible("m^100", "m")).toMatch(/names no unit: .*limit is 99/);
    expect(tryParseUnit("m^100")).toBeUndefined();
  });
});
