// The entry "@mark1russell7/quantity/schema": the zod schemas of the amounts. The root entry of
// the package does not import zod.
import { z } from "zod";
import { UnitError, parseUnit, sameVector } from "./parse.ts";
import type { Extent, Quantity, Unknown } from "./quantity.ts";
import { STATISTICS, unitRefusal, whyNoValueIn } from "./quantity.ts";
import { shownText } from "./unit-text.ts";
import type { Kind } from "./units.ts";
import { KINDS } from "./units.ts";

/** This word is a kind of the package, or `derived`: a unit whose dimension has no name, for example `W/m^2`. */
export type KindOrDerived = Kind | "derived";

/** The check of a unit. The reason of a unit that is not in the table, or not canonical, is the text of the `UnitError` of `quantity`. */
const checkUnit =
  (kinds: readonly KindOrDerived[], target: string | undefined) =>
  (unit: string, ctx: z.RefinementCtx): void => {
    const refuse = (message: string): void => ctx.addIssue({ code: "custom", message });
    const refusal = unitRefusal(unit);
    if (refusal !== undefined) return refuse(refusal.message);
    const { kind } = parseUnit(unit);
    if (kinds.length > 0 && !kinds.includes(kind)) return refuse(`${unit} has the kind ${kind}, and this field takes the kind ${kinds.join(" or ")}`);
    const why = target === undefined ? undefined : whyNoValueIn(unit, target);
    if (why !== undefined) refuse(`${unit} does not convert to ${String(target)}: ${why}`);
  };

/** One kind, or a list of one kind or more. */
type Kinds = KindOrDerived | readonly KindOrDerived[];

/**
 * This function gives the list of the kinds of a schema. No argument means each kind. An empty list names no kind, thus it gives a `RangeError`.
 * A list from data that lost its kinds then does not open the field to each unit.
 */
const listOf = (kinds: Kinds | undefined): readonly KindOrDerived[] => {
  if (kinds === undefined) return [];
  const list = typeof kinds === "string" ? [kinds] : kinds;
  if (list.length === 0) throw new RangeError("an empty list of kinds accepts no unit: name a kind, or give no list for each kind");
  return list;
};

const named = (kinds: readonly KindOrDerived[]): string => (kinds.length === 0 ? "any" : kinds.join("|"));

/** An example of a unit for each kind, for the JSON Schema of a field. */
const EXAMPLES: Readonly<Record<KindOrDerived, readonly string[]>> = {
  time: ["s", "min"],
  length: ["m", "mi"],
  mass: ["g", "lb"],
  temperature: ["degC", "K"],
  data: ["B", "MiB"],
  money: ["USD", "EUR"],
  count: ["count", "{request}"],
  ratio: ["ratio", "%"],
  level: ["dB"],
  frequency: ["Hz", "{request}/s"],
  "transfer-rate": ["MT/s"],
  "data-rate": ["Mbit/s", "B/s"],
  speed: ["m/s", "km/h"],
  area: ["m^2", "acre"],
  volume: ["L", "cup"],
  energy: ["kcal", "kWh"],
  power: ["W", "kW"],
  current: ["A", "mA"],
  voltage: ["V", "mV"],
  charge: ["Ah"],
  resistance: ["ohm"],
  "specific-power": ["W/kg"],
  "specific-volume-rate": ["mL/(min·kg)"],
  "money-rate": ["USD/mo", "EUR/yr"],
  "energy-price": ["USD/kWh"],
  derived: ["W/m^2", "USD/m^2"],
};

/** This function gives the text and the examples of a unit field. A model that fills the JSON Schema of the field reads them. */
const describeUnit = (kinds: readonly KindOrDerived[], target: string | undefined): { description: string; examples: string[] } => {
  const shown = kinds.length === 0 ? (["time", "data", "money"] as const) : kinds;
  const fits = (unit: string): boolean => target === undefined || whyNoValueIn(unit, target) === undefined;
  const examples = [...new Set([...(target === undefined ? [] : [target]), ...shown.flatMap((kind) => EXAMPLES[kind])])].filter(fits);
  const of = kinds.length === 0 ? "" : ` of the kind ${kinds.join(" or ")}`;
  return {
    description: `The canonical spelling of a unit${of}${target === undefined ? "" : ` that converts to ${target}`}. Factors join with a · and one slash divides. A counted thing stands in braces.`,
    examples,
  };
};

/** These are the options of a unit schema. */
export interface UnitOptions {
  /**
   * This text is the unit that each accepted unit converts to, for example `s`. A kind is only a dimension: the kind `time` has
   * `s/{request}`, and that unit does not convert to `s`. With this option, `valueIn` has a number for each accepted amount.
   */
  readonly convertsTo?: string;
}

/**
 * This function gives the option with the canonical spelling of its unit. A unit with the dimension of none of the kinds gives a
 * `UnitError`, because such a schema accepts nothing.
 */
const targetOf = (kinds: readonly KindOrDerived[], { convertsTo }: UnitOptions): UnitOptions => {
  if (convertsTo === undefined) return {};
  const { symbol, vector, kind } = parseUnit(convertsTo);
  const fits = kinds.length === 0 || kinds.some((each) => (each === "derived" ? kind === each : sameVector(KINDS[each], vector)));
  if (!fits) throw new UnitError(`${shownText(symbol)} has the kind ${kind}, and no unit of the kind ${kinds.join(" or ")} converts to it`, "not-convertible");
  return { convertsTo: symbol };
};

/**
 * This schema accepts a canonical unit, of one of these kinds when it names kinds. It throws a `UnitError` when the unit of
 * `convertsTo` is not in the table, or when no unit of the kinds converts to it. An empty list of kinds gives a `RangeError`. The metadata has
 * a description and examples, thus the JSON Schema of the field tells how to write a unit.
 */
export const unitSchema = (kinds?: Kinds, options: UnitOptions = {}): z.ZodType<string, string> => {
  const list = listOf(kinds);
  const target = targetOf(list, options);
  return z
    .string()
    .superRefine(checkUnit(list, target.convertsTo))
    .meta({ unit: named(list), ...target, ...describeUnit(list, target.convertsTo) });
};

/** These are the options of the schema of an amount or of an extent. */
export interface QuantityOptions extends UnitOptions {
  /** The amount is more than zero: the duration of a visit, a price. */
  readonly positive?: boolean;
  /** The amount is zero or more: the fat in a food. */
  readonly nonnegative?: boolean;
}

/** This function gives the schema of the number of an amount. */
const valueSchema = ({ positive, nonnegative }: QuantityOptions): z.ZodNumber =>
  positive === true ? z.number().positive() : nonnegative === true ? z.number().nonnegative() : z.number();

/**
 * This schema accepts `{ value, unit }`: a finite amount in a canonical unit of these kinds, or of
 * all kinds when it names none. A kind does not say that the amount converts to the usual unit of the
 * kind: the option `convertsTo` does. Its input type is its output type, thus a schema that contains it
 * keeps a typed input.
 */
export const quantitySchema = (kinds?: Kinds, options: QuantityOptions = {}): z.ZodType<Quantity, Quantity> =>
  z
    .strictObject({ value: valueSchema(options), unit: unitSchema(kinds, options) })
    .meta({ quantity: named(listOf(kinds)), ...targetOf(listOf(kinds), options) });

/**
 * This schema accepts a quantity, or no limit at all: `{ "value": "infinite", "unit": "s" }`. No limit is larger than each amount, thus the
 * options `positive` and `nonnegative` accept it.
 */
export const extentSchema = (kinds?: Kinds, options: QuantityOptions = {}): z.ZodType<Extent, Extent> =>
  z
    .strictObject({ value: z.union([valueSchema(options), z.literal("infinite")]), unit: unitSchema(kinds, options) })
    .meta({ quantity: named(listOf(kinds)), unbounded: true, ...targetOf(listOf(kinds), options) });

/** This schema accepts a value that nobody can give, and the reason. */
export const unknownSchema: z.ZodType<Unknown, Unknown> = z.strictObject({
  unknown: z.string().min(1),
  unit: unitSchema().optional(),
});

/** This schema accepts the name of a statistic: `p99`, `mean`. */
export const statisticSchema: z.ZodEnum<{ [K in (typeof STATISTICS)[number]]: K }> =
  z.enum(STATISTICS);

/** The parts of the definition of a wrapper: the schema inside it, or the two sides of a pipe. */
interface WrapperDef {
  readonly innerType?: z.ZodType;
  readonly in?: z.ZodType;
}

/**
 * This function tells if a schema, under any wrapper, is the schema of a quantity. It reads the metadata `quantity`, which a refinement and a
 * new description keep. It looks into `optional`, `nullable`, `default`, `prefault`, `catch`, `readonly`, `nonoptional`, and the input of a pipe or
 * a transform.
 *
 * Generated SQL can then give it a number column and a unit column, not one JSON column. The metadata is data of the schema. Thus it
 * tells the answer also for a schema of a second copy of this package.
 */
export const isQuantitySchema = (schema: z.ZodType): boolean => {
  let current: z.ZodType | undefined = schema;
  while (current !== undefined) {
    if (typeof current.meta()?.["quantity"] === "string") return true;
    const def: WrapperDef = (current as unknown as { def: WrapperDef }).def;
    current = def.innerType ?? def.in;
  }
  return false;
};
