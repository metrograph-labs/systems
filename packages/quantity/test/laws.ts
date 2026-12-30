import { deriveSeed, random } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import type { Draw } from "../src/structure.ts";

/**
 * The laws that the entries `/structure` of this repository claim, as properties of `fast-check`. The catalog of
 * `@mark1russell7/structures` has the same laws. That package is not on npm, thus the tests here cannot import it. Its check reads the
 * released packages, and its result then replaces this file.
 */

type Apply = (...values: readonly unknown[]) => unknown;
interface Named {
  readonly apply: Apply;
}
interface Carrier {
  readonly equals: (a: unknown, b: unknown) => boolean;
  readonly contains: (value: unknown) => boolean;
  readonly sample: (random: Draw) => unknown;
  readonly show: (value: unknown) => string;
}
/** A structure with the fields of each level. A law reads the fields that its level has. */
interface Shape {
  readonly name: string;
  readonly carrier: Carrier;
  readonly claims: Readonly<Record<string, true>>;
  readonly refuted?: ReadonlyArray<{ readonly law: string; readonly arguments: readonly unknown[] }>;
  readonly op: Named;
  readonly identity: { readonly value: unknown };
  readonly inverse: Named;
  readonly leq: Named;
  readonly meet: Shape;
  readonly join: Shape;
  readonly map: Named;
  readonly back: Named;
  readonly source: Shape;
  readonly target: Shape;
  readonly actor: Shape;
  readonly act: Named;
  readonly over: Shape;
  readonly encode: Named;
  readonly decode: Named;
  readonly foreign: readonly unknown[];
}
interface Law {
  /** This function gives the carrier of each argument. */
  readonly from: (s: Shape) => readonly Pick<Carrier, "sample">[];
  readonly holds: (s: Shape, values: readonly unknown[]) => boolean;
}
type Decoded = { readonly tag: "ok"; readonly value: unknown } | { readonly tag: "err" };

const own = (count: number, holds: Law["holds"]): Law => ({ from: (s) => Array.from({ length: count }, () => s.carrier), holds });
const mapped = (count: number, holds: Law["holds"]): Law => ({ from: (s) => Array.from({ length: count }, () => s.source.carrier), holds });
const op = (s: Shape, a: unknown, b: unknown): unknown => s.op.apply(a, b);
const same = (s: Shape, a: unknown, b: unknown): boolean => s.carrier.equals(a, b);
const leq = (s: Shape, a: unknown, b: unknown): boolean => s.leq.apply(a, b) === true;
const throughJson = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
const sharedParts = (s: Shape): ReadonlyArray<readonly [Shape, Shape]> => [
  [s.source, s.target],
  ...(["meet", "join"] as const).flatMap((part) => (s.source[part] && s.target[part] ? [[s.source[part], s.target[part]] as const] : [])),
];

const LAWS: Readonly<Record<string, Law>> = {
  closed: own(2, (s, [a, b]) => s.carrier.contains(op(s, a, b))),
  associative: own(3, (s, [a, b, c]) => same(s, op(s, op(s, a, b), c), op(s, a, op(s, b, c)))),
  commutative: own(2, (s, [a, b]) => same(s, op(s, a, b), op(s, b, a))),
  idempotent: own(1, (s, [a]) => same(s, op(s, a, a), a)),
  leftIdentity: own(1, (s, [a]) => same(s, op(s, s.identity.value, a), a)),
  rightIdentity: own(1, (s, [a]) => same(s, op(s, a, s.identity.value), a)),
  inverseClosed: own(1, (s, [a]) => s.carrier.contains(s.inverse.apply(a))),
  leftInverse: own(1, (s, [a]) => same(s, op(s, s.inverse.apply(a), a), s.identity.value)),
  rightInverse: own(1, (s, [a]) => same(s, op(s, a, s.inverse.apply(a)), s.identity.value)),
  reflexive: own(1, (s, [a]) => leq(s, a, a)),
  antisymmetric: own(2, (s, [a, b]) => !leq(s, a, b) || !leq(s, b, a) || same(s, a, b)),
  transitive: own(3, (s, [a, b, c]) => !leq(s, a, b) || !leq(s, b, c) || leq(s, a, c)),
  total: own(2, (s, [a, b]) => leq(s, a, b) || leq(s, b, a)),
  meetAgrees: own(2, (s, [a, b]) => leq(s, a, b) === same(s, op(s.meet, a, b), a)),
  joinAgrees: own(2, (s, [a, b]) => leq(s, a, b) === same(s, op(s.join, a, b), b)),
  meetAbsorbs: own(2, (s, [a, b]) => same(s, op(s.meet, a, op(s.join, a, b)), a)),
  joinAbsorbs: own(2, (s, [a, b]) => same(s, op(s.join, a, op(s.meet, a, b)), a)),
  distributive: own(3, (s, [a, b, c]) => same(s, op(s.meet, a, op(s.join, b, c)), op(s.join, op(s.meet, a, b), op(s.meet, a, c)))),
  mapClosed: mapped(1, (s, [a]) => s.target.carrier.contains(s.map.apply(a))),
  keepsOperations: mapped(2, (s, [a, b]) =>
    sharedParts(s)
      .filter(([from, to]) => from.op && to.op)
      .every(([from, to]) => same(s.target, s.map.apply(op(from, a, b)), op(to, s.map.apply(a), s.map.apply(b)))),
  ),
  keepsIdentities: mapped(0, (s) => same(s.target, s.map.apply(s.source.identity.value), s.target.identity.value)),
  keepsInverses: mapped(1, (s, [a]) => same(s.target, s.map.apply(s.source.inverse.apply(a)), s.target.inverse.apply(s.map.apply(a)))),
  keepsOrder: mapped(2, (s, [a, b]) => !leq(s.source, a, b) || leq(s.target, s.map.apply(a), s.map.apply(b))),
  injective: mapped(1, (s, [a]) => {
    const back = s.back.apply(s.map.apply(a));
    return back !== undefined && same(s.source, back, a);
  }),
  encodesToJson: own(1, (s, [a]) => fc.stringify(throughJson(s.encode.apply(a))) === fc.stringify(s.encode.apply(a))),
  decodesBack: own(1, (s, [a]) => {
    const back = s.decode.apply(throughJson(s.encode.apply(a))) as Decoded;
    return back.tag === "ok" && same(s, back.value, a);
  }),
  refusesForeign: { from: () => [], holds: (s) => s.foreign.every((value) => (s.decode.apply(value) as Decoded).tag === "err") },
  actionClosed: { from: (s) => [s.actor.carrier, s.carrier], holds: (s, [g, p]) => s.carrier.contains(s.act.apply(g, p)) },
  actionIdentity: own(1, (s, [p]) => same(s, s.act.apply(s.actor.identity.value, p), p)),
  actionAssociative: {
    from: (s) => [s.actor.carrier, s.actor.carrier, s.carrier],
    holds: (s, [g, h, p]) => same(s, s.act.apply(op(s.actor, g, h), p), s.act.apply(g, s.act.apply(h, p))),
  },
  actionDistributive: {
    from: (s) => [s.actor.carrier, s.carrier, s.carrier],
    holds: (s, [g, p, q]) => same(s, s.act.apply(g, op(s.over, p, q)), op(s.over, s.act.apply(g, p), s.act.apply(g, q))),
  },
  // the laws of a domain: each sample is a member, and the text tells it from each other value
  sampleIsMember: own(1, (s, [a]) => s.carrier.contains(a)),
  equalsItself: own(1, (s, [a]) => same(s, a, a)),
  showAgrees: own(2, (s, [a, b]) => same(s, a, b) === (s.carrier.show(a) === s.carrier.show(b))),
};

const SEED = 20261229;
const RUNS = 200;

/** This function tells if a law holds at one tuple. A throw is a failure, because a claimed law holds at each tuple. */
const holdsAt = (law: Law, structure: Shape, values: readonly unknown[]): boolean => {
  try {
    return law.holds(structure, values);
  } catch {
    return false;
  }
};

/** This function tells if a law holds on random tuples. `fast-check` gives the seed of each tuple, and the domains draw the values. */
const holdsOnSamples = (law: Law, structure: Shape, label: string): boolean =>
  !fc.check(
    fc.property(fc.integer({ min: 0 }), (seed) => {
      const draw = random(seed);
      return holdsAt(
        law,
        structure,
        law.from(structure).map((carrier) => carrier.sample(draw)),
      );
    }),
    { seed: deriveSeed(SEED, label), numRuns: RUNS },
  ).failed;

/**
 * This function gives each claimed law of a structure that fails, and each refutation that does not fail its law. It reads the parts of a
 * structure too. An empty list tells that the structure says the truth.
 */
export const brokenLaws = (structure: object, path = (structure as Shape).name): readonly string[] => {
  const shape = structure as Shape;
  const lawOf = (name: string): Law => {
    const law = Object.hasOwn(LAWS, name) ? LAWS[name] : undefined;
    if (law === undefined) throw new Error(`${path} claims ${name}, and this file has no such law`);
    return law;
  };
  return [
    ...Object.keys(shape.claims)
      .filter((name) => !holdsOnSamples(lawOf(name), shape, `${path}/${name}`))
      .map((name) => `${path}: ${name}`),
    ...(shape.refuted ?? []).filter((entry) => holdsAt(lawOf(entry.law), shape, entry.arguments)).map(({ law }) => `${path}: ${law} holds, and it is refuted`),
    ...(["meet", "join", "over", "source", "target"] as const).flatMap((part) => (shape[part] === undefined ? [] : brokenLaws(shape[part], `${path}/${part}`))),
  ];
};

/** This function gives the broken laws with no path: the names, one time each. A test of a wrong operation reads them. */
export const brokenNames = (structure: object): readonly string[] => [
  ...new Set(brokenLaws(structure).map((text) => text.slice(text.lastIndexOf(": ") + 2))),
];

/** One type of the list `TYPES` of an entry. */
interface TypeForm {
  readonly name: string;
  readonly domain: object;
  readonly codecs: readonly object[];
  readonly structures: readonly object[];
  readonly maps: readonly object[];
}

/** This function gives the broken laws of a type: its domain, its codecs, its structures and its maps. */
export const brokenLawsOfType = (type: TypeForm): readonly string[] => [
  ...brokenLaws({ name: `${type.name}/domain`, carrier: type.domain, claims: { sampleIsMember: true, equalsItself: true, showAgrees: true } }),
  ...[...type.codecs, ...type.structures, ...type.maps].flatMap((structure) => brokenLaws(structure)),
];
