// The prefixes of SI and of IEC 80000-13, and the rule that makes a unit with a prefix.
import { mul } from "@mark1russell7/rational";
import type { Atom } from "./dimensions.ts";
import { atom, decimal } from "./dimensions.ts";

/** Each prefix with its name and its size. The prefix of `micro` is `u`, and it shows as `µ`. */
const PREFIXES = {
  n: ["nano", "1e-9"],
  u: ["micro", "1e-6"],
  m: ["milli", "1e-3"],
  c: ["centi", "0.01"],
  h: ["hecto", "100"],
  k: ["kilo", "1e3"],
  M: ["mega", "1e6"],
  G: ["giga", "1e9"],
  T: ["tera", "1e12"],
  P: ["peta", "1e15"],
  Ki: ["kibi", "1024"],
  Mi: ["mebi", "1048576"],
  Gi: ["gibi", "1073741824"],
  Ti: ["tebi", "1099511627776"],
  Pi: ["pebi", "1125899906842624"],
} as const;

/** A prefix that a unit of the package can have. */
export type Prefix = keyof typeof PREFIXES;

/** UCUM writes the micro as `u`. Other texts write one of two letters: the micro sign U+00B5 and the Greek letter U+03BC. */
const MICRO = ["µ", "μ"];

/**
 * This function makes the units of an atom with some prefixes, in the order of the prefixes. Each of them reads its name
 * (`kilowatt`) and the name with each other word of the atom (`kilowatts`). It also reads the code of UCUM with the prefix (`kBy`) and the
 * spellings of `more`.
 * All the other facts of the atom stay, for example what it counts.
 *
 * @param base - The atom with no prefix
 * @param prefixes - The prefixes that the atom takes, for example `["k", "M"]`
 * @param more - Other spellings for a prefix, for example `{ k: ["KB"] }`
 */
export const prefixed = (base: Atom, prefixes: readonly Prefix[], more: Readonly<Partial<Record<Prefix, readonly string[]>>> = {}): Atom[] =>
  prefixes.map((prefix) => {
    const [name, size] = PREFIXES[prefix];
    const { symbol, name: baseName, vector, factor, aliases = [], ...rest } = base;
    const codes = [symbol, ...aliases.filter((alias) => alias === "By")];
    const words = [baseName, ...aliases].filter((alias) => /^[a-z][a-z-]{2,}$/.test(alias));
    const spellings = new Set([
      ...(prefix === "u" ? MICRO.flatMap((micro) => codes.map((code) => `${micro}${code}`)) : []),
      ...(more[prefix] ?? []),
      ...codes.slice(1).map((code) => `${prefix}${code}`),
      ...words.map((word) => `${name}${word}`),
    ]);
    return atom(`${prefix}${symbol}`, `${name}${baseName}`, vector, mul(factor, decimal(size)), {
      ...rest,
      ...(prefix === "u" ? { display: `µ${symbol}` } : {}),
      aliases: [...spellings],
    });
  });
