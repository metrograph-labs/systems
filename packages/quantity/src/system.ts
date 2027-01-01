import type { Rational } from "@mark1russell7/rational";
import { ONE, ZERO, add, div, mul, pow, rational, sub, toNumber } from "@mark1russell7/rational";
import type { Atom, Base, Kind, Vector } from "./dimensions.ts";
import { BASES, KINDS } from "./dimensions.ts";
import { MAX_CACHED, MAX_EXPONENTS, MAX_UNIT_TEXT, UnitError, isAnnotation, joinFactors, keep, powerText, shownText } from "./unit-text.ts";

export type { UnitErrorCode } from "./unit-text.ts";
export { UnitError, unitErrorCode } from "./unit-text.ts";

/** A component is one factor of a unit: an atom, a count of a thing named in braces, or an atom with such a name. */
export interface Component {
  /** This record is the named unit of the factor. A plain count has none. */
  readonly atom?: Atom;
  /** The annotation `{rep}` counts reps, and `%{1RM}` is a percentage of a one-rep max. */
  readonly annotation?: string;
  /** The exponent has a sign: what follows the slash divides. */
  readonly exponent: number;
}

/** A unit is a spelling resolved into what arithmetic uses. */
export interface Unit {
  /** The symbol is its canonical spelling: the symbols of the atoms, `·` between factors, and one `/`. */
  readonly symbol: string;
  /** These records are the factors of the unit, in the order of the spelling. */
  readonly components: readonly Component[];
  /** This record gives the exponent of each base dimension. It has no exponent of 0. */
  readonly vector: Vector;
  /** One of the unit is this number of the base units, exactly. */
  readonly factor: Rational;
  /** Only a lone affine unit (°F, °C) has an offset, also with a name in braces. A compound of it is a difference. */
  readonly offset?: Rational;
  /** This word is the named dimension of the unit, or `derived` when the unit has no named dimension. */
  readonly kind: Kind | "derived";
  /**
   * The counts are what it counts, with exponents: bpm counts beats, and `{set}/wk` counts sets per week. A share of a thing has the
   * key `of:` and the name: `%{1RM}` has `of:1RM`. No name in braces has a colon, thus the two keys stay apart.
   */
  readonly counts: Readonly<Record<string, number>>;
  /**
   * These names keep it apart from the units of the same vector (`Atom.apart`), with exponents: `uSv/h` has a
   * weighted dose, and `nW/(cm^2·sr)` is per steradian. A unit without such a name does not have the field.
   */
  readonly apart?: Readonly<Record<string, number>>;
  /** This flag tells that the unit is a logarithmic level, for example a decibel. */
  readonly log: boolean;
  /** The parameter is what its size changes with: a jiffy needs the HZ of the kernel. */
  readonly param?: "hz";
}

/** These are the facts about the measured system that a conversion uses. */
export interface MeasuredOn {
  /** The timer frequency of the kernel converts jiffies: at 250, one jiffy is 4 ms. */
  readonly hz?: number | undefined;
}

/**
 * A unit system is a table of atoms and the functions that read and convert the spellings of its
 * units. The root entry has the system of all atoms. The entry `./time` has a system of the times,
 * the frequencies and the counts only. Thus a bundle that converts only times does not get the
 * other tables.
 */
export interface UnitSystem {
  readonly atoms: readonly Atom[];
  readonly atomBySymbol: ReadonlyMap<string, Atom>;
  /** This function gives the atom that a spelling names: its symbol or one of its aliases. */
  readonly lookupAtom: (spelling: string) => Atom | undefined;
  /**
   * This function resolves a unit from its spelling. The spelling has symbols or their aliases,
   * factors joined by `·`, `*` or `.`, and slashes. All that follows the first slash divides: "kcal/h·kg" and
   * "kcal/h/kg" are per hour per kilogram. A factor can have a power (`m^2`, or `m2` as UCUM writes it) and say what it
   * counts (`{rep}`). The exponents of a unit add to 99 at most, each without its sign, and its text has 256 characters
   * at most. Each other text is a `UnitError`.
   */
  readonly parseUnit: (spelling: string) => Unit;
  /** This function gives the unit of a spelling, or undefined when the spelling names no unit. */
  readonly tryParseUnit: (spelling: string) => Unit | undefined;
  /** This function tells if stored data can have this spelling. Only the canonical spelling is correct. */
  readonly isCanonicalUnit: (spelling: string) => boolean;
  /**
   * This function gives the canonical spelling of a unit, for data from another system: "hr" is "h". It keeps the order of the
   * factors, thus `kW·h` and `h·kW` are one unit with two canonical spellings. Use `unitKey` to compare units.
   */
  readonly canonicalUnit: (spelling: string) => string;
  /**
   * This function gives one text for each unit, whatever the order of its factors. `kW·h` and `h·kW` have the same key, and so do
   * `m·m` and `m^2`. Use it as the key of a map. A different unit of the same size has a different key: `J` is not `W·s`.
   */
  readonly unitKey: (spelling: string) => string;
  /** This function gives the named dimension of a unit, or `derived` when its dimension has no name. */
  readonly kindOf: (spelling: string) => Kind | "derived";
  /**
   * This function gives the reason that `from` cannot become `to`, or undefined when it can. A spelling that names no unit
   * gives a reason, not an error.
   */
  readonly whyNotConvertible: (from: string, to: string) => string | undefined;
  /** This function tells if `from` can become `to`. A spelling that names no unit gives false, not an error. */
  readonly convertible: (from: string, to: string) => boolean;
  /** This function converts a value in one unit, exactly, into another unit. */
  readonly convertExact: (value: Rational, from: string, to: string, on?: MeasuredOn) => Rational;
  /**
   * This function gives the number that one `from` is in `to`, as a double: `factorOf("MiB", "B")` is 1048576. The system
   * keeps the factor of each pair, thus a loop over many amounts converts each pair one time. These give a `UnitError`: a
   * pair that does not convert, an absolute temperature and a unit that depends on the HZ of the kernel.
   */
  readonly factorOf: (from: string, to: string) => number;
  /**
   * This function gives the canonical spelling of the product of two units. The exponents of one
   * factor add, and a factor with the exponent 0 cancels: `{request}/s` times `{core}·ms/{request}`
   * is `{core}·ms/s`. A factor does not cancel a different atom: `ms/s` stays. The units `count` and `ratio` are plain
   * numbers, thus they go away next to a different factor. When each factor cancels, the result is `ratio`.
   */
  readonly multiplyUnits: (a: string, b: string) => string;
  /** This function gives the canonical spelling of the quotient of two units: `a` divided by `b`, as `multiplyUnits` does. */
  readonly divideUnits: (a: string, b: string) => string;
}

/** This function tells if two exponent vectors are equal. An exponent that is absent is 0. */
export const sameVector = (a: Vector, b: Vector): boolean =>
  BASES.every((base) => (a[base] ?? 0) === (b[base] ?? 0));

const isEmpty = (vector: Vector): boolean => BASES.every((base) => (vector[base] ?? 0) === 0);

/** This text starts the key of a share in the counts of a unit. */
export const SHARE = "of:";

const spell = (component: Component): string =>
  powerText(
    `${component.atom?.symbol ?? ""}${component.annotation !== undefined ? `{${component.annotation}}` : ""}`,
    Math.abs(component.exponent),
  );

/** This function writes the factors of a unit, in their order, as its canonical spelling. */
const spellAll = (components: readonly Component[]): string =>
  joinFactors(components.filter((c) => c.exponent > 0).map(spell), components.filter((c) => c.exponent < 0).map(spell));

/**
 * This function gives the offset of a unit from its factors. An affine atom alone is an absolute temperature, also when it says whose
 * temperature it is: 37 `degC{body}` is 98.6 `degF{body}`. In each compound, the atom is a difference.
 */
const offsetOf = (components: readonly Component[]): Rational | undefined => {
  const [lone] = components;
  return components.length === 1 && lone?.exponent === 1 ? lone.atom?.offset : undefined;
};

/** This function tells if a factor is a plain number: `count` or `ratio` with no name. It has no effect on a product. */
const isNeutral = ({ atom, annotation }: Component): boolean =>
  atom !== undefined &&
  annotation === undefined &&
  atom.factor.n === 1n &&
  atom.factor.d === 1n &&
  isEmpty(atom.vector) &&
  atom.log !== true &&
  atom.counts === undefined &&
  atom.apart === undefined;

/**
 * This function joins the equal factors of some lists, each list to the power of its sign. It keeps the order of the first use, and it
 * drops each factor with the exponent 0.
 */
const mergeFactors = (...lists: ReadonlyArray<readonly [components: readonly Component[], sign: 1 | -1]>): Component[] => {
  const factors = new Map<string, Component>();
  for (const [components, sign] of lists) {
    for (const component of components) {
      const key = JSON.stringify([component.atom?.symbol ?? null, component.annotation ?? null]);
      factors.set(key, { ...component, exponent: (factors.get(key)?.exponent ?? 0) + sign * component.exponent });
    }
  }
  return [...factors.values()].filter((component) => component.exponent !== 0);
};

const NAMED: ReadonlyArray<readonly [Kind, Vector]> = (
  Object.entries(KINDS) as Array<[Kind, Vector]>
).filter(([kind]) => !["count", "ratio", "level", "frequency", "transfer-rate"].includes(kind));

const isCount = ({ atom }: Component): boolean => atom === undefined || (isEmpty(atom.vector) && atom.share !== true);

const resolveKind = (
  vector: Vector,
  components: readonly Component[],
  counts: Readonly<Record<string, number>>,
  apart: Readonly<Record<string, number>>,
): Kind | "derived" => {
  if (isEmpty(vector)) {
    if (components.some((c) => c.atom?.log === true)) return "level";
    // an exchange rate and a steradian have no dimension, and they are no plain number
    if (Object.keys(apart).length > 0) return "derived";
    if (components.some((c) => c.atom?.share === true)) return "ratio";
    // `{core}·ms/s` counts cores, and `m/km` is the quotient of two lengths
    return Object.keys(counts).length > 0 || components.every(isCount) ? "count" : "ratio";
  }
  if (sameVector(vector, KINDS.frequency)) {
    return (counts["transfer"] ?? 0) > 0 ? "transfer-rate" : "frequency";
  }
  return NAMED.find(([, named]) => sameVector(named, vector))?.[0] ?? "derived";
};

/** A cache of the values of pairs of spellings. */
interface PairCache<V> {
  readonly get: (first: string, second: string) => V | undefined;
  readonly keep: (first: string, second: string, value: V) => V;
}

/**
 * This function makes a cache of the values of pairs of spellings. A row for each first spelling costs no new string at
 * each call, as a joined key does. The cache becomes empty when it has `MAX_CACHED` pairs, as `keep` does for a map.
 */
const pairCache = <V>(): PairCache<V> => {
  const rows = new Map<string, Map<string, V>>();
  let size = 0;
  return {
    get: (first, second) => rows.get(first)?.get(second),
    keep: (first, second, value) => {
      if (size >= MAX_CACHED) {
        rows.clear();
        size = 0;
      }
      const row = rows.get(first) ?? new Map<string, V>();
      rows.set(first, row.set(second, value));
      size += 1;
      return value;
    },
  };
};

/** This function gives the factor of a unit on one system: the size of a jiffy changes with the HZ of the kernel. */
export const factorOn = (unit: Unit, on: MeasuredOn | undefined): Rational => {
  if (unit.param !== "hz") return unit.factor;
  const hz = on?.hz;
  if (hz === undefined || !Number.isInteger(hz) || hz <= 0) {
    throw new UnitError(`${unit.symbol} depends on the kernel's HZ: say which, as { hz: 250 }`, "parameter");
  }
  const jiffies = unit.components
    .filter((component) => component.atom?.param === "hz")
    .reduce((sum, component) => sum + component.exponent, 0);
  return mul(unit.factor, pow(rational(1n, BigInt(hz)), jiffies));
};

const counted = (unit: Unit): string => {
  const names = Object.entries(unit.counts).map(([name, power]) =>
    powerText(name.startsWith(SHARE) ? `of ${name.slice(SHARE.length)}` : name, power),
  );
  return names.length === 0 ? "nothing in particular" : names.join(" and ");
};

/** This function gives the text of the names that keep a unit apart: "weighted dose", "per steradian", "plain". */
const apartText = (unit: Unit): string => {
  const names = Object.entries(unit.apart ?? {}).map(
    ([name, power]) => `${power < 0 ? "per " : ""}${powerText(name, Math.abs(power))}`,
  );
  return names.length === 0 ? "plain" : names.join(" and ");
};

/** This function adds an exponent to a name. It reads own keys only: a unit can count a `{constructor}`, and each object inherits that name. */
const raise = (powers: Record<string, number>, name: string, by: number): void => {
  powers[name] = (Object.hasOwn(powers, name) ? (powers[name] as number) : 0) + by;
};

/** This function gives the names of a record in one order, thus two units with the same names give the same text. */
const namesKey = (powers: Readonly<Record<string, number>> = {}): string => JSON.stringify(Object.entries(powers).sort());

/** This function says what a unit measures: "kg measures mass", "s^3 has the dimension time^3". */
const measured = ({ symbol, vector, kind }: Unit): string => {
  const shown = shownText(symbol);
  if (isEmpty(vector)) return `${shown} has no dimension`;
  if (kind !== "derived") return `${shown} measures ${kind.replaceAll("-", " ")}`;
  const side = (sign: 1 | -1): string[] =>
    BASES.filter((base) => sign * (vector[base] ?? 0) > 0).map((base) => powerText(base, Math.abs(vector[base] as number)));
  return `${shown} has the dimension ${joinFactors(side(1), side(-1))}`;
};

/** This function freezes a unit, because each caller gets the same object from the cache. */
const freezeUnit = (unit: Unit): Unit => {
  for (const component of unit.components) Object.freeze(component);
  for (const part of [unit.components, unit.vector, unit.factor, unit.counts, unit.apart]) Object.freeze(part);
  return Object.freeze(unit);
};

/**
 * This function divides a factor at each `.` outside braces: UCUM writes `cm^2.sr` for `cm^2·sr`. The caller
 * divides a factor only when the whole factor is not a spelling of the table, thus `fl. oz` stays one atom.
 */
const ucumFactors = (token: string): string[] => {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let at = 0; at < token.length; at += 1) {
    const char = token[at];
    if (char === "{") depth += 1;
    else if (char === "}") depth -= 1;
    else if (char === "." && depth === 0) {
      parts.push(token.slice(start, at));
      start = at + 1;
    }
  }
  parts.push(token.slice(start));
  return parts;
};

/**
 * This function makes a unit system from a table of atoms and the whole spellings of other systems. Each spelling of an atom (its symbol
 * and its aliases) names one atom only. A whole spelling stands for a unit of the table, and it has no meaning without the list.
 * Each other table gives an error.
 */
export const unitSystem = (
  atoms: readonly Atom[],
  spellings: Readonly<Record<string, string>> = {},
): UnitSystem => {
  const bySpelling = new Map<string, Atom>();
  for (const a of atoms) {
    for (const spelling of [a.symbol, ...(a.aliases ?? [])]) {
      const taken = bySpelling.get(spelling);
      if (taken !== undefined && taken !== a) {
        throw new Error(`unit spelling ${spelling} names both ${taken.symbol} and ${a.symbol}`);
      }
      bySpelling.set(spelling, a);
    }
  }
  const atomBySymbol: ReadonlyMap<string, Atom> = new Map(atoms.map((a) => [a.symbol, a]));
  const lookupAtom = (spelling: string): Atom | undefined => bySpelling.get(spelling);

  const parseComponent = (token: string, sign: 1 | -1, whole: string): Component => {
    const unknown = (text: string): UnitError =>
      new UnitError(`unknown unit ${shownText(text)}${text === whole.trim() ? "" : ` in ${shownText(whole)}`}`, "unknown-unit");
    if (token === "") throw new UnitError(`unit ${shownText(whole)}: an empty factor`);
    const named = lookupAtom(token);
    if (named !== undefined) return { atom: named, exponent: sign };
    // UCUM writes a power with no caret: m2, s-1. A space before it makes a second value: "2 h 5" is not h^5
    const match = /^(.*?)(?:\{([^{}]*)\})?(?:(?:\^|(?<![\s\d]))([+-]?\d+))?$/.exec(token);
    const [, text = "", braces, power = "1"] = match ?? [];
    const exponent = sign * Number(power);
    const annotation = braces?.trim();
    if (annotation !== undefined && !isAnnotation(annotation)) {
      throw new UnitError(`unit ${shownText(whole)}: {${shownText(braces as string)}} is not a name of what it counts`);
    }
    const trimmed = text.trim();
    const atom = lookupAtom(trimmed);
    if (atom === undefined && (trimmed !== "" || annotation === undefined)) throw unknown(trimmed === "" ? token : trimmed);
    if (exponent === 0) throw new UnitError(`unit ${shownText(whole)}: a factor with the exponent 0 measures nothing`);
    return { ...(atom !== undefined ? { atom } : {}), ...(annotation !== undefined ? { annotation } : {}), exponent };
  };

  const side = (text: string, sign: 1 | -1, whole: string): Component[] => {
    let body = text.trim();
    if (body.startsWith("(") && body.endsWith(")")) body = body.slice(1, -1).trim();
    if (body === "") return [];
    if (/[()]/.test(body)) throw new UnitError(`unit ${shownText(whole)}: parentheses only around a divisor`);
    return body.split(/[·*]/).flatMap((token) => {
      const trimmed = token.trim();
      try {
        return [parseComponent(trimmed, sign, whole)];
      } catch (error) {
        const factors = ucumFactors(trimmed);
        if (!(error instanceof UnitError) || factors.length === 1) throw error;
        return factors.map((factor) => parseComponent(factor.trim(), sign, whole));
      }
    });
  };

  /** This function reads the factors of a spelling that is not in the list of the whole spellings. */
  const factorsOf = (whole: string, spelling: string): readonly Component[] => {
    const atom = lookupAtom(whole);
    if (atom !== undefined) return [{ atom, exponent: 1 }];
    const [numerator = "", ...divisors] = whole.split("/");
    const below = divisors.map((divisor) => side(divisor, -1, spelling));
    const components = [...side(numerator, 1, spelling), ...below.flat()];
    if (components.length === 0) throw new UnitError(`unit ${shownText(spelling)}: nothing to measure in`);
    if (below.some((divisor) => divisor.length === 0)) throw new UnitError(`unit ${shownText(spelling)}: nothing after a slash`);
    return components;
  };

  const unitOf = (components: readonly Component[], spelling: string): Unit => {
    // before the exact factor, because the work for the factor grows with the exponents
    const exponents = components.reduce((sum, component) => sum + Math.abs(component.exponent), 0);
    if (exponents > MAX_EXPONENTS) {
      throw new UnitError(`unit ${shownText(spelling)}: its exponents add to ${exponents}, and the limit is ${MAX_EXPONENTS}`, "limit");
    }

    const vector: Partial<Record<Base, number>> = {};
    const counts: Record<string, number> = {};
    const apart: Record<string, number> = {};
    let factor: Rational = ONE;
    let param: "hz" | undefined;
    for (const { atom, annotation, exponent } of components) {
      for (const [base, power] of Object.entries(atom?.vector ?? {}) as Array<[Base, number]>) {
        vector[base] = (vector[base] ?? 0) + power * exponent;
      }
      if (atom !== undefined) factor = mul(factor, pow(atom.factor, exponent));
      // GT{read} counts transfers and reads
      if (atom?.counts !== undefined) raise(counts, atom.counts, exponent);
      // %{1RM} is a percentage OF a one-rep max, not a count of them
      if (annotation !== undefined) raise(counts, atom?.share === true ? `${SHARE}${annotation}` : annotation, exponent);
      if (atom?.param !== undefined) param = atom.param;
      if (atom?.apart !== undefined) raise(apart, atom.apart, exponent);
    }
    for (const powers of [counts, apart]) for (const [name, power] of Object.entries(powers)) if (power === 0) delete powers[name];
    for (const base of BASES) if (vector[base] === 0) delete vector[base];

    const log = components.some((c) => c.atom?.log === true);
    if (log && (components.length !== 1 || components[0]?.exponent !== 1)) {
      throw new UnitError(`unit ${shownText(spelling)}: a logarithmic level cannot be part of a compound`, "level");
    }
    const offset = offsetOf(components);
    return freezeUnit({
      symbol: spellAll(components),
      components,
      vector,
      factor,
      ...(offset !== undefined ? { offset } : {}),
      kind: resolveKind(vector, components, counts, apart),
      counts,
      ...(Object.keys(apart).length > 0 ? { apart } : {}),
      log,
      ...(param !== undefined ? { param } : {}),
    });
  };

  const wholes = new Map(Object.entries(spellings));
  for (const [spelling, target] of wholes) {
    let plain: Unit | undefined;
    try {
      plain = unitOf(factorsOf(spelling, spelling), spelling);
    } catch {
      // the spelling has no meaning without the list, as it must be
    }
    if (plain !== undefined) throw new Error(`unit spelling ${spelling} stands for ${target}, and it names ${plain.symbol} without the list`);
    try {
      unitOf(factorsOf(target, target), target);
    } catch (error) {
      throw new Error(`unit spelling ${spelling} stands for ${target}, and that names no unit`, { cause: error });
    }
  }

  const cache = new Map<string, Unit>();

  const parseUnit = (spelling: string): Unit => {
    const hit = cache.get(spelling);
    if (hit !== undefined) return hit;
    if (spelling.length > MAX_UNIT_TEXT) {
      throw new UnitError(`unit ${shownText(spelling)}: it has ${spelling.length} characters, and the limit is ${MAX_UNIT_TEXT}`, "limit");
    }
    const trimmed = spelling.trim();
    if (trimmed === "") throw new UnitError("an empty unit");
    return keep(cache, spelling, unitOf(factorsOf(wholes.get(trimmed) ?? trimmed, spelling), spelling));
  };

  const tryParseUnit = (spelling: string): Unit | undefined => {
    try {
      return parseUnit(spelling);
    } catch (error) {
      if (error instanceof UnitError) return undefined;
      throw error;
    }
  };

  /** This function gives the unit of a spelling, or the reason that it names none. */
  const unitOrReason = (spelling: string): Unit | string => {
    try {
      return parseUnit(spelling);
    } catch (error) {
      if (error instanceof UnitError) return `${shownText(spelling)} names no unit: ${error.message}`;
      throw error;
    }
  };

  // The reason of each pair of spellings, or null when the pair converts.
  const reasons = pairCache<string | null>();
  const whyNotConvertible = (from: string, to: string): string | undefined => {
    const known = reasons.get(from, to);
    if (known !== undefined) return known ?? undefined;
    const a = unitOrReason(from);
    if (typeof a === "string") return a;
    const b = unitOrReason(to);
    // the cache holds only units: a text that names none can come from a stranger, one time each
    if (typeof b === "string") return b;
    return reasons.keep(from, to, reasonOf(a, b) ?? null) ?? undefined;
  };

  const reasonOf = (a: Unit, b: Unit): string | undefined => {
    if (!sameVector(a.vector, b.vector)) return `${measured(a)} and ${measured(b)}`;
    const [from, to] = [shownText(a.symbol), shownText(b.symbol)];
    if (namesKey(a.counts) !== namesKey(b.counts)) return `${from} counts ${counted(a)} and ${to} ${counted(b)}`;
    if (namesKey(a.apart) !== namesKey(b.apart)) return `${from} (${apartText(a)}) and ${to} (${apartText(b)}) stay apart`;
    if ((a.log || b.log) && a.symbol !== b.symbol) {
      const levels = a.log && b.log ? `${from} and ${to} are levels` : `${a.log ? from : to} is a level`;
      return `${levels}, and a level converts only to itself`;
    }
    return undefined;
  };

  /** This function gives the two units of a conversion, or throws the reason that the one cannot become the other. */
  const pairOf = (from: string, to: string): readonly [Unit, Unit] => {
    const why = whyNotConvertible(from, to);
    if (why !== undefined) throw new UnitError(`cannot convert ${shownText(from)} to ${shownText(to)}: ${why}`, "not-convertible");
    return [parseUnit(from), parseUnit(to)];
  };

  const convertExact = (value: Rational, from: string, to: string, on?: MeasuredOn): Rational => {
    const [a, b] = pairOf(from, to);
    // one unit needs no work, thus a jiffy is a jiffy with no HZ
    if (a.symbol === b.symbol) return value;
    const base = mul(add(value, a.offset ?? ZERO), factorOn(a, on));
    return sub(div(base, factorOn(b, on)), b.offset ?? ZERO);
  };

  /** This function gives the factors with no plain number. When only plain numbers stay, it gives the symbol of the one that stays. */
  const withoutNeutral = (factors: readonly Component[]): readonly Component[] | "count" | "ratio" => {
    const kept = factors.filter((component) => !isNeutral(component));
    if (kept.length > 0) return kept;
    return factors.some((component) => component.atom?.symbol === "count") ? "count" : "ratio";
  };

  /**
   * This function joins the factors of `a` and of `b` to the power `sign`. The factors keep their
   * order: the factors of `a`, then the new factors of `b`. Thus the product of two units is the same
   * amount in each order, and its spelling can change with the order.
   */
  const productOf = (from: string, by: string, sign: 1 | -1): string => {
    const what = `${sign === 1 ? "the product" : "the quotient"} of ${shownText(from)} and ${shownText(by)}`;
    const a = parseUnit(from);
    const b = parseUnit(by);
    for (const unit of [a, b]) {
      if (unit.log) throw new UnitError(`${what}: ${unit.symbol} is a level, and a level has no product`, "level");
      if (unit.offset !== undefined) {
        throw new UnitError(`${what}: ${unit.symbol} alone is an absolute temperature, and it has no product`, "offset");
      }
    }
    const factors = withoutNeutral(mergeFactors([a.components, 1], [b.components, sign]));
    if (typeof factors === "string") {
      if (lookupAtom(factors) === undefined) throw new UnitError(`${what}: each factor cancels, and the table has no unit ${factors}`);
      return factors;
    }
    const symbol = spellAll(factors);
    if (offsetOf(factors) !== undefined) {
      // a compound of degC is a difference of temperatures, and degC alone is an absolute temperature
      throw new UnitError(`${what}: it leaves ${symbol} alone, and ${symbol} alone is an absolute temperature`, "offset");
    }
    return parseUnit(symbol).symbol;
  };

  const unitKey = (spelling: string): string => {
    const unit = parseUnit(spelling);
    const factors = withoutNeutral(mergeFactors([unit.components, 1]));
    if (typeof factors === "string") return factors;
    const key = spellAll([...factors].sort((a, b) => (spell(a) < spell(b) ? -1 : 1)));
    // `degC·s/s` is a difference, thus it is not the absolute temperature `degC`
    return unit.offset === undefined && offsetOf(factors) !== undefined ? `${key}^1` : key;
  };

  const factors = pairCache<number>();
  const factorOf = (from: string, to: string): number => {
    const known = factors.get(from, to);
    if (known !== undefined) return known;
    const [a, b] = pairOf(from, to);
    for (const unit of [a, b]) {
      if (unit.offset !== undefined) {
        throw new UnitError(`${unit.symbol} is an absolute temperature, and it has no factor: use convert`, "offset");
      }
      if (unit.param === "hz") {
        throw new UnitError(`${unit.symbol} depends on the kernel's HZ, and it has no factor: use convert with { hz }`, "parameter");
      }
    }
    return factors.keep(from, to, a.symbol === b.symbol ? 1 : toNumber(div(a.factor, b.factor)));
  };

  // The product and the quotient of each pair of spellings.
  const products = { [1]: pairCache<string>(), [-1]: pairCache<string>() };
  const productKept = (from: string, by: string, sign: 1 | -1): string =>
    products[sign].get(from, by) ?? products[sign].keep(from, by, productOf(from, by, sign));

  return {
    atoms,
    atomBySymbol,
    lookupAtom,
    parseUnit,
    tryParseUnit,
    isCanonicalUnit: (spelling) => tryParseUnit(spelling)?.symbol === spelling,
    canonicalUnit: (spelling) => parseUnit(spelling).symbol,
    unitKey,
    kindOf: (spelling) => parseUnit(spelling).kind,
    whyNotConvertible,
    convertible: (from, to) => whyNotConvertible(from, to) === undefined,
    multiplyUnits: (a, b) => productKept(a, b, 1),
    divideUnits: (a, b) => productKept(a, b, -1),
    convertExact,
    factorOf,
  };
};
