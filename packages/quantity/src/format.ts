import { pluralOf } from "@mark1russell7/text/plural";
import type { Component } from "./parse.ts";
import { convertExact, parseUnit, whyNotConvertible } from "./parse.ts";
import type { Extent, Quantity, Unknown } from "./quantity.ts";
import { MAX_PLACES, checkCount, convert, roundExact } from "./quantity.ts";
import * as q from "@mark1russell7/rational";
import type { Rational } from "@mark1russell7/rational";
import type { MeasuredOn, Unit } from "./system.ts";
import { UnitError } from "./system.ts";
import { joinFactors, keep, powerText, shownText } from "./unit-text.ts";
import { notFinite } from "./values.ts";
import { ONE_IN_S, SAID, SAME_FOR_MANY, SPOKEN } from "./words.ts";

/** The plural form of each name of a counted thing that the rules of English do not give: `{ "large": "large" }`. */
export type Plurals = Readonly<Record<string, string>>;

/** These are the options of a text on a scale. The scale itself gives the digits. */
export interface ShowOptions {
  /** This option shows a + on a positive amount, for changes. */
  readonly signed?: boolean;
  /** This record gives the plural form of a name in braces, for a name whose form is not the usual one: 2 `{large}` reads "2 large". */
  readonly plurals?: Plurals;
}

/** These are the options of the text of an amount. */
export interface FormatOptions extends ShowOptions {
  /**
   * This number is the most decimal places to show, from 0 to 100 (the default is 2). Money shows exactly this
   * many when it is given. Otherwise money shows its cents only when it has cents: $400, $42.49. An amount of money
   * below the smallest coin then shows 2 significant digits: $0.000003/token. Thus only an amount of 0 shows as $0.
   */
  readonly digits?: number;
  /**
   * This number is the significant digits to show, from 1 to 100. A small number gets the decimal places that it needs: with 3, the
   * text is "0.0336", "3.36" and "336". The whole part always shows in full, and money keeps its cents: $1,234.50. With
   * `digits` too, the text has at most `digits` decimal places.
   */
  readonly significant?: number;
}

/**
 * One part of the text of an amount, as `formatToParts` of `Intl.NumberFormat` gives it. The values of the parts, joined, are the text.
 *
 * - `minusSign` and `plusSign` are the sign.
 * - `number` is the digits with their commas and their point, or `∞`.
 * - `currency` is the symbol of a currency in front of the number.
 * - `unit` is the unit after the number.
 * - `literal` is a space, or the text of an unknown value.
 */
export interface AmountPart {
  /** This word tells what the part is. */
  readonly type: "minusSign" | "plusSign" | "currency" | "number" | "unit" | "literal";
  /** This text is the part. */
  readonly value: string;
}

/** An amount as written, with no sign: the symbol in front, the number, the gap and the unit. */
interface Written {
  readonly lead: string;
  readonly shown: string;
  readonly gap: "" | " ";
  readonly unit: string;
}

/**
 * This function makes the name of a counted thing plural for an amount that is not one: 12 reps, 1 rep. A name that ends in s is
 * plural already and stays, if the words do not know it as one thing: 4 cpus, 4 statuses. A name with a digit or a capital letter stays too.
 */
const plural = (name: string, many: boolean, plurals: Plurals | undefined): string => {
  if (!many) return name;
  if (plurals !== undefined && Object.hasOwn(plurals, name)) return plurals[name] as string;
  return SAME_FOR_MANY.has(name) || !/^[a-z][a-z ]*$/.test(name) || (name.endsWith("s") && !ONE_IN_S.test(name)) ? name : pluralOf(name);
};

const showComponent = ({ atom, annotation, exponent }: Component, many: boolean, plurals: Plurals | undefined): string => {
  const counted = annotation === undefined ? "" : atom?.share === true ? ` of ${annotation}` : ` ${annotation}`;
  return powerText(atom === undefined ? plural(annotation ?? "", many, plurals) : `${atom.display ?? atom.symbol}${counted}`, Math.abs(exponent));
};

/** The text of each unit that was shown, keyed by its count (1 or many) and its spelling. */
const unitTexts = new Map<string, string>();

/**
 * This function gives how a unit reads next to an amount: "kcal/(h·kg)", "sets/wk", "% of 1RM", "mph".
 *
 * @param unit - The unit, in any spelling
 * @param many - False for an amount of one: "set/wk"
 * @param plurals - The plural form of each name that the rules of English do not give
 */
export const formatUnit = (unit: string, many = true, plurals?: Plurals): string => {
  if (plurals !== undefined) return unitText(parseUnit(unit), many, plurals);
  const key = `${many ? "n" : "1"}${unit}`;
  return unitTexts.get(key) ?? keep(unitTexts, key, unitText(parseUnit(unit), many, plurals));
};

const unitText = ({ symbol, components }: Unit, many: boolean, plurals: Plurals | undefined): string =>
  (Object.hasOwn(SAID, symbol) ? SAID[symbol] : undefined) ??
  joinFactors(
    components.filter((c) => c.exponent > 0).map((c, index) => showComponent(c, many && index === 0, plurals)),
    components.filter((c) => c.exponent < 0).map((c) => showComponent(c, false, plurals)),
  );

/**
 * This function gives the currency that a unit is a price in: the one factor above the slash, with the exponent 1. Money then leads with its
 * symbol, whatever it is per: $500/mo, $42.49, €1.85/L. Each other unit gives undefined.
 */
const currencyOf = ({ components }: Unit): Component["atom"] => {
  const [lead, ...rest] = components;
  const isPrice = lead?.exponent === 1 && lead.atom?.vector.money === 1 && Object.keys(lead.atom.vector).length === 1;
  return isPrice && rest.every((c) => c.exponent < 0) ? lead.atom : undefined;
};

/**
 * This function puts a unit next to a shown number. It is the one place with the rules of a text: `format`, each step of a scale and each
 * part of a compound use it. Thus one amount has one form in each of them.
 */
const write = (shown: string, unit: string, plurals?: Plurals): Written => {
  const parsed = parseUnit(unit);
  // the word agrees with the shown number: 1.001 d is "1 day"
  const one = shown === "1";
  // a bare count is just its number: 15 retries is "15", what it counts is the field's to say. A plain ratio has no
  // unit to show: a detour of 1.32 is "1.32"
  if (parsed.symbol === "count" || parsed.symbol === "ratio") return { lead: "", shown, gap: "", unit: "" };
  const spoken = Object.hasOwn(SPOKEN, parsed.symbol) ? SPOKEN[parsed.symbol] : undefined;
  if (spoken !== undefined) return { lead: "", shown, gap: " ", unit: spoken[one ? 0 : 1] };
  const text = formatUnit(unit, !one, plurals);
  // a currency without a symbol follows the number with its code: 12.50 CHF, 85 SEK/MWh
  const currency = currencyOf(parsed)?.display;
  // what the money is for, and what it is per, follow the number: "$1,234.50 tax", "$500/mo"
  if (currency !== undefined) return { lead: currency, shown, gap: "", unit: text.slice(currency.length) };
  // a percentage and a temperature scale sit against the number: 34.5%, 72°F. Other ratios do not: 410 ppm. A unit
  // with no factor above the slash follows the number: 120/min
  const [lead] = parsed.components;
  const tight = (parsed.components.length === 1 && (lead?.atom?.symbol === "%" || parsed.offset !== undefined)) || text.startsWith("/");
  return { lead: "", shown, gap: tight ? "" : " ", unit: text };
};

const writtenText = ({ lead, shown, gap, unit }: Written): string => `${lead}${shown}${gap}${unit}`;

/** A text of an amount before its parts are joined: the sign, and one written amount or each part of a compound. */
interface Text {
  readonly sign: "" | "-" | "+";
  readonly parts: readonly Written[];
}

const joined = ({ sign, parts }: Text): string => `${sign}${parts.length === 1 ? writtenText(parts[0] as Written) : parts.map(writtenText).join(" ")}`;

const partsOf = ({ sign, parts }: Text): AmountPart[] => {
  const all: AmountPart[] = sign === "" ? [] : [{ type: sign === "-" ? "minusSign" : "plusSign", value: sign }];
  for (const [index, { lead, shown, gap, unit }] of parts.entries()) {
    if (index > 0) all.push({ type: "literal", value: " " });
    if (lead !== "") all.push({ type: "currency", value: lead });
    all.push({ type: "number", value: shown });
    if (gap !== "") all.push({ type: "literal", value: gap });
    if (unit !== "") all.push({ type: "unit", value: unit });
  }
  return all;
};

/** This function gives the sign of a text. A shown number of 0 has no sign: -0.001 s is "0 s", not "-0 s". */
const signOf = (isZero: boolean, negative: boolean, signed: boolean | undefined): "" | "-" | "+" =>
  isZero ? "" : negative ? "-" : signed === true ? "+" : "";

/** This function refuses a value that is no amount: a text or a record from data can have one. */
const checkFinite = ({ value, unit }: Quantity): void => {
  if (!Number.isFinite(value)) throw new RangeError(notFinite(value, unit));
};

/** These are the formats of numbers, one for each pair of the least and the most decimal places. */
const formats = new Map<string, Intl.NumberFormat>();

/**
 * This function prints a number in the format of en-US. A call of `toLocaleString` with options makes a new
 * format each time. That is most of the time of a call, thus this function makes each format one time.
 */
const number = (value: number, least: number, most: number): string => {
  const key = `${least}:${most}`;
  const format = formats.get(key) ?? keep(formats, key, new Intl.NumberFormat("en-US", { minimumFractionDigits: least, maximumFractionDigits: most }));
  return format.format(value);
};

const checkDigits = (digits: number | undefined, significant: number | undefined): void => {
  if (digits !== undefined) checkCount(digits, "the count of decimal places");
  if (significant !== undefined) checkCount(significant, "the count of significant digits", 1);
};

/** The decimal places that show the significant digits of a value of 0 or more. */
const significantPlaces = (significant: number, value: number): number =>
  value === 0 ? 0 : Math.min(MAX_PLACES, Math.max(0, significant - 1 - Math.floor(Math.log10(value))));

/** This function tells if a shown number is not 0. */
const showsAny = (shown: string): boolean => /[1-9]/.test(shown);

/**
 * The shown number of an amount with no sign. The number `coin` is the decimal places of the smallest coin of a currency that leads
 * the text, and undefined for each other unit. Money with no `digits` shows as 0 only for an amount of 0.
 */
const shownNumber = (
  magnitude: number,
  { digits, significant }: FormatOptions,
  money: boolean,
  coin?: number,
): string => {
  const upTo = (most: number): string => {
    if (coin === undefined) return number(magnitude, 0, most);
    // money has all of its cents, or none: $42.50 and $400
    return number(magnitude, q.isInteger(roundExact(q.fromNumber(magnitude), most)) ? 0 : Math.min(coin, most), most);
  };
  if (digits !== undefined) {
    if (significant === undefined) return number(magnitude, coin === undefined ? 0 : digits, digits);
    return upTo(Math.min(digits, Math.max(coin ?? 0, significantPlaces(significant, magnitude))));
  }
  if (!money) return upTo(significant === undefined ? 2 : significantPlaces(significant, magnitude));
  const cents = coin ?? 2;
  const kept = significant ?? (magnitude < 10 ** -cents ? 2 : 1);
  const shown = upTo(Math.max(cents, significantPlaces(kept, magnitude)));
  // no text with 100 decimal places shows a price below 1e-100
  return magnitude === 0 || showsAny(shown) ? shown : magnitude.toExponential(1);
};

const textFor = (amount: Extent, options: FormatOptions): Text => {
  const parsed = parseUnit(amount.unit);
  if (amount.value === "infinite") return { sign: signOf(false, false, options.signed), parts: [write("∞", amount.unit, options.plurals)] };
  checkFinite(amount);
  const currency = currencyOf(parsed);
  const shown = shownNumber(Math.abs(amount.value), options, (parsed.vector.money ?? 0) > 0, currency === undefined ? undefined : (currency.decimals ?? 2));
  return { sign: signOf(!showsAny(shown), amount.value < 0, options.signed), parts: [write(shown, amount.unit, options.plurals)] };
};

/**
 * This function prints an amount: "$1,234.56", "$500/mo", "7,875 s", "34.5%", "72°F", "12 reps", "120/min", "∞ s", and a ratio as "1.32".
 * An amount with no limit has the form of a number, with the sign ∞. A value that is not finite gives a `RangeError`.
 */
export const format = (amount: Extent | Unknown, options: FormatOptions = {}): string => {
  checkDigits(options.digits, options.significant);
  return "unknown" in amount ? `unknown: ${amount.unknown}` : joined(textFor(amount, options));
};

/**
 * This function gives the text of `format` in parts: the sign, the number and the unit. Thus a page can style the number and the unit apart,
 * with no cut of a text.
 */
export const formatToParts = (amount: Extent | Unknown, options: FormatOptions = {}): readonly AmountPart[] => {
  checkDigits(options.digits, options.significant);
  return "unknown" in amount ? [{ type: "literal", value: `unknown: ${amount.unknown}` }] : partsOf(textFor(amount, options));
};

/** One step of a scale: a unit of quantity, and the decimal places of an amount in it. */
export interface ScaleStep {
  /**
   * The unit of the step. The text shows its symbol, thus the unit reads back from the text. Two things do not read back: the digits that
   * the rounding takes away, and a name in braces, which shows with no braces.
   */
  readonly unit: string;
  /** This number is the most decimal places, from 0 to 100 (the default is 2). */
  readonly digits?: number;
  /**
   * This number is the significant digits, from 1 to 100. The decimal places then shrink as the number grows, but stay at most
   * `digits`: with 2, the text is "0.42", "3.5" and "120".
   */
  readonly significant?: number;
  /**
   * This option always shows the decimal places that `digits` and `significant` leave: "1.0", not "1". With `digits: 2` and
   * `significant: 2`, the text is "0.50", "3.0" and "120".
   */
  readonly fixed?: boolean;
}

/** The whole units of a compound, for example "2 h 5 min". */
export interface ScaleCompound {
  /** The units of the compound, from the largest to the smallest. Each other order gives a `RangeError`. */
  readonly units: readonly string[];
  /** This number is the most units that the text names, 1 or more (the default is all). The smallest of them is rounded. */
  readonly parts?: number;
}

/**
 * A scale is the units that an amount can show in, as data. The steps go from the smallest unit to the largest. An
 * amount shows in the largest step that it fills after the rounding of the step below. Above the last step, the
 * compound names whole units.
 */
export interface Scale {
  readonly steps: readonly ScaleStep[];
  readonly compound?: ScaleCompound;
}

/** The decimal places of a value of 0 or more in a step. */
const placesOf = (step: ScaleStep, value: number): number => {
  const digits = step.digits ?? 2;
  if (step.significant === undefined || value === 0) return digits;
  return Math.min(digits, significantPlaces(step.significant, value));
};

/** This function gives an amount in a unit, exactly: 9995 ms is 1999/200 s, not the double 9.995. */
const exactIn = (amount: Quantity, unit: string): Rational => convertExact(q.fromNumber(amount.value), amount.unit, unit);

/** This function gives the size of one `unit` in `of`, exactly. */
const sizeIn = (unit: string, of: string): Rational => convertExact(q.ONE, unit, of);

/**
 * This function gives the unit above a step: the next step, or the smallest unit of the compound that is larger than the step. The last step
 * of a scale with no compound has none.
 */
const nextAbove = ({ steps, compound }: Scale, index: number): string | undefined => {
  const { unit } = steps[index] as ScaleStep;
  return steps[index + 1]?.unit ?? [...(compound?.units ?? [])].reverse().find((larger) => q.compare(sizeIn(larger, unit), q.ONE) > 0);
};

/** This function refuses a compound with a wrong count of parts, or with units that do not go from the largest to the smallest. */
const checkCompound = ({ units, parts }: ScaleCompound): void => {
  const smallest = units.at(-1);
  if (smallest === undefined) throw new RangeError("a compound of a scale needs one unit or more");
  if (parts !== undefined && !(Number.isInteger(parts) && parts >= 1)) {
    throw new RangeError(`the parts of a compound (${String(parts)}) must be a whole number of 1 or more`);
  }
  for (const [index, unit] of units.entries()) {
    const above = units[index - 1];
    if (above !== undefined && q.compare(sizeIn(above, smallest), sizeIn(unit, smallest)) <= 0) {
      throw new RangeError(`the units of a compound go from the largest to the smallest, and ${above} comes before ${unit}`);
    }
  }
};

/** This function refuses a scale with a unit that cannot show the amount, or with a count of digits that is not correct. */
const checkScale = (amount: Extent, { steps, compound }: Scale): void => {
  for (const step of steps) checkDigits(step.digits, step.significant);
  const whole = compound?.units ?? [];
  for (const unit of [...steps.map((step) => step.unit), ...whole]) {
    const why = whyNotConvertible(amount.unit, unit);
    if (why !== undefined) throw new UnitError(`cannot show ${shownText(amount.unit)} on a scale with ${unit}: ${why}`, "not-convertible");
  }
  const point = whole.length > 1 ? whole.find((unit) => parseUnit(unit).offset !== undefined) : undefined;
  if (point !== undefined) throw new UnitError(`a compound cannot have ${point}: an absolute temperature has no whole parts`, "offset");
  if (compound !== undefined) checkCompound(compound);
};

/** The text of a whole number of a unit of a compound: "2 h", "1 day", "3 days". */
const writeWhole = (whole: number, unit: string, plurals: Plurals | undefined): Written => write(number(whole, 0, 0), unit, plurals);

/**
 * This function gives the parts of a compound from the whole numbers of its units. The lists end with the last unit that the text names. A
 * part that is 0 has no text, and a compound of 0 shows its smallest unit.
 */
const writeCompound = (wholes: readonly number[], units: readonly string[], plurals: Plurals | undefined): readonly Written[] => {
  const named = wholes.flatMap((whole, index) => (whole > 0 ? [writeWhole(whole, units[index] as string, plurals)] : []));
  return named.length > 0 ? named : [writeWhole(0, units.at(-1) as string, plurals)];
};

/** This function gives the first unit that a compound names: the largest unit that the amount fills, or the start of the last `parts` units. */
const startOf = (filled: number, count: number, parts: number): number => (filled >= 0 ? filled : Math.max(0, count - parts));

/**
 * The text of a compound for an amount, with its sign. Each whole part comes from the exact amount, and only the last part is rounded. Thus
 * 2 `yr` is "2 years", although a year is no whole number of months and days. A last part that fills the unit above goes into that unit:
 * 59 min 59.6 s is 1 h, and not 59 min 60 s.
 */
const compoundText = (amount: Quantity, compound: ScaleCompound, options: ShowOptions): Text => {
  const { units } = compound;
  const smallestUnit = units.at(-1) as string;
  const sizes = units.map((unit) => sizeIn(unit, smallestUnit));
  const parts = compound.parts ?? units.length;
  const signed = exactIn(amount, smallestUnit);
  let rest = q.abs(signed);
  const start = startOf(
    sizes.findIndex((size) => q.compare(rest, size) >= 0),
    sizes.length,
    parts,
  );
  const last = Math.min(start + parts, sizes.length) - 1;
  const wholes: Rational[] = sizes.slice(0, last + 1).map(() => q.ZERO);
  for (let index = start; index <= last; index++) {
    const size = sizes[index] as Rational;
    const whole = index === last ? roundExact(q.div(rest, size), 0) : q.floor(q.div(rest, size));
    wholes[index] = whole;
    rest = q.sub(rest, q.mul(whole, size));
  }
  for (let index = last; index > 0; index--) {
    if (q.compare(q.mul(wholes[index] as Rational, sizes[index] as Rational), sizes[index - 1] as Rational) < 0) break;
    wholes[index - 1] = q.add(wholes[index - 1] as Rational, q.ONE);
    wholes[index] = q.ZERO;
  }
  const isZero = wholes.every((whole) => q.sign(whole) === 0);
  return {
    sign: signOf(isZero, q.sign(signed) < 0, options.signed),
    parts: writeCompound(wholes.map(q.toNumber), isZero ? units : units.slice(0, last + 1), options.plurals),
  };
};

const textOnScale = (amount: Extent, scale: Scale, options: ShowOptions): Text => {
  if (amount.value === "infinite") {
    checkScale(amount, scale);
    return textFor(amount, options);
  }
  return fastOnScale(amount, scale, options) ?? exactOnScale(amount, scale, options);
};

/**
 * This function prints an amount on a scale: "512 B", "1.5 KiB", "3.5 ms", "1.25 s", "2 min 5 s". It rounds the
 * amount in a step before it compares the amount with the next step. Thus 1,048,575 B gives "1 MiB", not "1,024 KiB".
 * The unit has the same place as in the text of `format`.
 *
 * The text is the text of the exact rational work. A fast path with doubles gives most texts, and the exact work runs
 * only when the doubles cannot decide a rounding or a comparison.
 *
 * An extent with no limit fits no step, thus it shows in its own unit, as `format` shows it: "∞ s".
 */
export const formatOnScale = (amount: Extent, scale: Scale, options: ShowOptions = {}): string => joined(textOnScale(amount, scale, options));

/** This function gives the text of `formatOnScale` in parts, as `formatToParts` does for `format`. A compound has a number and a unit for each part. */
export const formatOnScaleToParts = (amount: Extent, scale: Scale, options: ShowOptions = {}): readonly AmountPart[] =>
  partsOf(textOnScale(amount, scale, options));

/** The largest double below which each integer is exact. */
const SAFE = 2 ** 53;

/**
 * This number is the relative distance from a half, or from a size, below which the fast path does not decide. The
 * error of the doubles is at most 6 units in the last place (6 × 2^-53). 2^-48 is 32 units, thus each decision that
 * passes this filter is the decision of the exact value.
 */
const TIE = 2 ** -48;

/** An amount in one unit for the fast path: `n / d` with safe integers when it is exact, else only the double `x`. */
interface Near {
  readonly x: number;
  readonly n?: number;
  readonly d?: number;
}

/** The plan of a step for amounts in one unit. It is a copy of the step, thus a later change of the scale does not change half of a plan. */
interface StepPlan {
  readonly step: ScaleStep;
  /** One unit of the amount is `p / q` of the step unit. */
  readonly p: number;
  readonly q: number;
  /** The size of one unit of the next step in the step unit, or undefined when no step is above. */
  readonly next: Rational | undefined;
  /**
   * An amount of this many step units or more fills the next step, whatever its rounding is: a rounding moves it by 1/2 at most. The
   * number is twice the size of the next step, and 2 or more.
   */
  readonly passed: number;
}

/** The plan of a compound for amounts in one unit. */
interface CompoundPlan {
  readonly units: readonly string[];
  /** The size of each unit in the smallest unit: integers, each a whole multiple of the next one. */
  readonly sizes: readonly number[];
  readonly parts: number;
  /** One unit of the amount is `p / q` of the smallest unit. */
  readonly p: number;
  readonly q: number;
}

interface Plan {
  readonly steps: readonly StepPlan[];
  readonly compound: CompoundPlan | undefined;
}

/** The plans of each scale, keyed by the unit of the amount. A plan of null tells that only the exact path applies. */
const plans = new WeakMap<Scale, Map<string, Plan | null>>();

/** This function gives `p / q` with safe integers for the size of one `from` in `to`, or undefined. */
const ratioOf = (from: string, to: string): readonly [number, number] | undefined => {
  const unitFrom = parseUnit(from);
  const unitTo = parseUnit(to);
  if (unitFrom.log || unitTo.log || unitFrom.offset !== undefined || unitTo.offset !== undefined) return undefined;
  const size = convertExact(q.ONE, from, to);
  return size.n <= 0n || size.n > BigInt(SAFE) || size.d > BigInt(SAFE) ? undefined : [Number(size.n), Number(size.d)];
};

const planOf = (unit: string, scale: Scale): Plan | null => {
  const { steps, compound } = scale;
  const stepPlans: StepPlan[] = [];
  for (const [index, step] of steps.entries()) {
    const ratio = ratioOf(unit, step.unit);
    if (ratio === undefined) return null;
    const next = nextAbove(scale, index);
    const size = next === undefined ? undefined : sizeIn(next, step.unit);
    const passed = size === undefined ? Number.POSITIVE_INFINITY : 2 * Math.max(1, q.toNumber(size));
    stepPlans.push({ step: { ...step }, p: ratio[0], q: ratio[1], next: size, passed });
  }
  if (compound === undefined) return { steps: stepPlans, compound: undefined };
  const smallestUnit = compound.units.at(-1) as string;
  const sizes: number[] = [];
  for (const u of compound.units) {
    const size = sizeIn(u, smallestUnit);
    if (size.d !== 1n || size.n > BigInt(SAFE)) return null;
    const whole = Number(size.n);
    // a year is no whole number of days: the doubles cannot round first and then name the parts
    if ((sizes.at(-1) ?? 0) % whole !== 0) return null;
    sizes.push(whole);
  }
  const ratio = ratioOf(unit, smallestUnit);
  if (ratio === undefined) return null;
  return { steps: stepPlans, compound: { units: [...compound.units], sizes, parts: compound.parts ?? sizes.length, p: ratio[0], q: ratio[1] } };
};

const planFor = (amount: Quantity, scale: Scale): Plan | null => {
  let byUnit = plans.get(scale);
  if (byUnit === undefined) {
    byUnit = new Map();
    plans.set(scale, byUnit);
  }
  let plan = byUnit.get(amount.unit);
  if (plan === undefined) {
    checkScale(amount, scale);
    plan = planOf(amount.unit, scale);
    keep(byUnit, amount.unit, plan);
  }
  return plan;
};

/** This function gives a magnitude `v` of 0 or more times `p / q`. */
const nearOf = (v: number, p: number, q: number): Near => {
  const x = (v * p) / q;
  return Number.isInteger(v) && v * p <= SAFE ? { x, n: v * p, d: q } : { x };
};

/** This function gives an integer `a / b` rounded down, for safe integers of 0 or more. */
const quotient = (a: number, b: number): number => (a - (a % b)) / b;

/** This function gives the amount times 10^places, rounded with a half going up, or undefined when it cannot decide. */
const roundNear = (near: Near, places: number): number | undefined => {
  if (places > 15) return undefined;
  const ten = 10 ** places;
  if (near.n !== undefined && near.d !== undefined) {
    const twice = 2 * near.n * ten + near.d;
    return twice <= SAFE ? quotient(twice, 2 * near.d) : undefined;
  }
  const scaled = near.x * ten;
  if (!(scaled < 2 ** 50)) return undefined;
  const t = scaled + 0.5;
  const whole = Math.floor(t);
  const tolerance = (scaled + 1) * TIE;
  return t - whole <= tolerance || whole + 1 - t <= tolerance ? undefined : whole;
};

/** This function tells if the amount is `size` or more, or gives undefined when it cannot decide. */
const atLeast = (near: Near, size: number): boolean | undefined => {
  if (near.n !== undefined && near.d !== undefined) {
    const right = size * near.d;
    return right <= SAFE ? near.n >= right : undefined;
  }
  return Math.abs(near.x - size) <= (near.x + size) * TIE ? undefined : near.x >= size;
};

/** The decimal places of a step, or undefined when a double near a power of 10 cannot decide them. */
const placesNear = (step: ScaleStep, near: Near): number | undefined => {
  const exact = near.n !== undefined;
  if (step.significant === undefined || near.x === 0 || exact) return placesOf(step, near.x);
  const low = 10 ** Math.floor(Math.log10(near.x));
  const margin = near.x * 2 ** -40;
  return Math.abs(near.x - low) <= margin || Math.abs(10 * low - near.x) <= margin ? undefined : placesOf(step, near.x);
};

/** The powers of 10 as bigints, for the comparison of a rounded amount with the next step. */
const TENS = Array.from({ length: 16 }, (_, k) => 10n ** BigInt(k));

/** The parts of a compound by the fast path, or undefined. They are the parts of `compoundText`, with integers of the smallest unit. */
const compoundNear = (magnitude: number, { sizes, units, parts, p, q }: CompoundPlan, plurals: Plurals | undefined): readonly Written[] | undefined => {
  const value = nearOf(magnitude, p, q);
  const firstOf = (near: Near): number | undefined => {
    for (let index = 0; index < sizes.length; index++) {
      const hit = atLeast(near, sizes[index] as number);
      if (hit === undefined) return undefined;
      if (hit) return index;
    }
    return startOf(-1, sizes.length, parts);
  };
  const start = firstOf(value);
  if (start === undefined) return undefined;
  const smallest = sizes[Math.min(start + parts, sizes.length) - 1] as number;
  const count = roundNear(
    value.n !== undefined && value.d !== undefined ? { x: value.x / smallest, n: value.n, d: value.d * smallest } : { x: value.x / smallest },
    0,
  );
  if (count === undefined || count * smallest > SAFE) return undefined;
  let rest = count * smallest;
  const wholes = sizes.map((size) => {
    const whole = quotient(rest, size);
    rest -= whole * size;
    return whole;
  });
  return writeCompound(wholes, units, plurals);
};

/** This function is the fast path of a text on a scale. It gives undefined when the doubles cannot decide a rounding or a comparison. */
const fastOnScale = (amount: Quantity, scale: Scale, { signed, plurals }: ShowOptions): Text | undefined => {
  if (!Number.isFinite(amount.value)) return undefined;
  if (scale.steps.length === 0 && scale.compound === undefined) return undefined;
  const plan = planFor(amount, scale);
  if (plan === null) return undefined;
  const negative = amount.value < 0;
  const magnitude = Math.abs(amount.value);
  for (const { step, p, q, next, passed } of plan.steps) {
    const near = nearOf(magnitude, p, q);
    if (near.x >= passed) continue;
    const places = placesNear(step, near);
    if (places === undefined) return undefined;
    const rounded = roundNear(near, places);
    if (rounded === undefined) return undefined;
    if (next === undefined || BigInt(rounded) * next.d < next.n * (TENS[places] as bigint)) {
      const shown = number(rounded / 10 ** places, step.fixed === true ? places : 0, places);
      return { sign: signOf(rounded === 0, negative, signed), parts: [write(shown, step.unit, plurals)] };
    }
  }
  if (plan.compound === undefined) return undefined;
  const parts = compoundNear(magnitude, plan.compound, plurals);
  return parts === undefined ? undefined : { sign: signOf(parts.every(({ shown }) => shown === "0"), negative, signed), parts };
};

/** This function tells if a rounded value of a step, with its sign, is one or more of a unit. The sign has no effect. */
const fills = (rounded: Rational, step: string, unit: string): boolean =>
  q.compare(q.abs(convertExact(rounded, step, unit)), q.ONE) >= 0;

/**
 * This function is the text on a scale with exact rational work only. It converts the amount with its sign,
 * and then takes the sign off: -5 `degC` is 23 `degF`, and 5 `degC` is 41 `degF`.
 */
const exactOnScale = (amount: Quantity, scale: Scale, options: ShowOptions): Text => {
  checkFinite(amount);
  const { steps, compound } = scale;
  if (steps.length === 0 && compound === undefined) throw new RangeError("a scale needs a step or a compound");
  checkScale(amount, scale);
  for (const [index, step] of steps.entries()) {
    const signed = exactIn(amount, step.unit);
    const negative = q.sign(signed) < 0;
    const value = q.abs(signed);
    const places = placesOf(step, q.toNumber(value));
    // the rounding is of the exact value: 9995 ms is 9.995 s and shows "10 s", where the double 9.995 * 100 rounds down
    const rounded = roundExact(value, places);
    const next = nextAbove(scale, index);
    if (next === undefined || !fills(negative ? q.neg(rounded) : rounded, step.unit, next)) {
      const shown = number(q.toNumber(rounded), step.fixed === true ? places : 0, places);
      return { sign: signOf(q.sign(rounded) === 0, negative, options.signed), parts: [write(shown, step.unit, options.plurals)] };
    }
  }
  return compoundText(amount, compound as ScaleCompound, options);
};

/**
 * This function is the fast path of `formatOnScale`. It gives undefined when the doubles cannot decide a rounding or a
 * comparison. It also gives undefined for a scale with a unit with an offset, a level or a large factor. The entry
 * does not export it.
 */
export const formatOnScaleFast = (amount: Quantity, scale: Scale): string | undefined => {
  const text = fastOnScale(amount, scale, {});
  return text === undefined ? undefined : joined(text);
};

/** This function is `formatOnScale` with exact rational work only. The entry does not export it. */
export const formatOnScaleExact = (amount: Quantity, scale: Scale): string => joined(exactOnScale(amount, scale, {}));

/** The scale of bytes with steps of 1024: B, KiB, MiB, GiB and TiB, with at most 1 decimal place. */
export const BYTES_1024: Scale = { steps: ["B", "KiB", "MiB", "GiB", "TiB"].map((unit) => ({ unit, digits: 1 })) };

/** The scale of bytes with steps of 1000: B, kB, MB, GB and TB, with at most 1 decimal place. */
export const BYTES_1000: Scale = { steps: ["B", "kB", "MB", "GB", "TB"].map((unit) => ({ unit, digits: 1 })) };

/** The scale of bits with steps of 1000: bit, kbit, Mbit, Gbit and Tbit, with at most 1 decimal place. */
export const BITS_1000: Scale = { steps: ["bit", "kbit", "Mbit", "Gbit", "Tbit"].map((unit) => ({ unit, digits: 1 })) };

/** The scale of the rate of a link with steps of 1000: bit/s, kbit/s, Mbit/s, Gbit/s and Tbit/s, with at most 1 decimal place. */
export const BITS_PER_SECOND_1000: Scale = { steps: BITS_1000.steps.map((step) => ({ ...step, unit: `${step.unit}/s` })) };

/**
 * The scale of a short time: "0.42 ms", "3.5 ms", "120 ms", "1.25 s", then 2 whole units from 1 min: "2 min 5 s",
 * "2 h 5 min".
 */
export const DURATION_MS: Scale = {
  steps: [
    { unit: "ms", digits: 2, significant: 2 },
    { unit: "s", digits: 2 },
  ],
  compound: { units: ["d", "h", "min", "s"], parts: 2 },
};

/**
 * The scale of a time from nanoseconds, for a span or a step of a program: "3 ns", "4.2 µs", "420 ms". From 1 s its texts
 * are the texts of `DURATION_MS`. That scale starts at milliseconds, thus it shows 3 ns as "0 ms".
 */
export const DURATION_NS: Scale = {
  steps: [
    { unit: "ns", digits: 1, significant: 2 },
    { unit: "us", digits: 1, significant: 2 },
    { unit: "ms", digits: 1, significant: 2 },
    { unit: "s", digits: 2 },
  ],
  compound: { units: ["d", "h", "min", "s"], parts: 2 },
};

/**
 * The scale of a duration with at most `parts` whole units, and with the small units below 1 s. A scale of its own for each count
 * keeps its plans, thus a second call does not make them again.
 */
const durations = new Map<number, Scale>();
const durationScale = (parts: number): Scale =>
  durations.get(parts) ??
  keep(durations, parts, { steps: [{ unit: "ns" }, { unit: "us" }, { unit: "ms" }], compound: { units: ["d", "h", "min", "s"], parts } });

/**
 * This function prints a time as people say it: "2 h 11 min 15 s", "45 min", "2 days 3 h". A time of less than a second shows in `ms`,
 * `us` or `ns`, with at most 2 decimal places: "250 ms", "1.5 µs". A time of 0 shows in its own unit, and a time below 0.005 ns
 * shows as `0 ns`. It is `formatOnScale` with a compound of days, hours, minutes and seconds.
 *
 * @param amount - The time
 * @param parts - The most units that the text names, 1 or more. The smallest of them is rounded.
 * @param on - The facts of the measured system. A time in jiffies needs the HZ of the kernel.
 */
export const formatDuration = (amount: Quantity, parts = 3, on?: MeasuredOn): string => {
  const time = parseUnit(amount.unit).param === undefined ? amount : convert(amount, "s", on);
  const scale = durationScale(parts);
  // the check of the scale comes first, thus a time of 0 refuses the same counts and units as each other time
  const text = formatOnScale(time, scale);
  return time.value === 0 ? format(time) : text;
};
