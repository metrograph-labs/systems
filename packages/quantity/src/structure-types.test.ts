import type { Constant as CatalogConstant, Decoded as CatalogDecoded, Binary, Carrier, Unary } from "@mark1russell7/structures/catalog";
import { describe, expect, it } from "vitest";
import type { Constant, Decoded, Domain, Draw, Operation } from "./structure.ts";

/** This type is true when the two types are the same type, and it is false for a field that is only in one of them. */
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

/** The fields of an interface as a plain record, thus two interfaces with different names can be the same. */
type Flat<T> = { [K in keyof T]: T[K] };

describe("the types of the entry /structure", () => {
  it("are the types of the library of the structures", () => {
    // the type check is the test: a copy that differs from its original makes this record false
    const same: readonly true[] = [
      true satisfies Same<Flat<Constant<number>>, Flat<CatalogConstant<number>>>,
      true satisfies Same<Flat<Decoded<number> & { tag: "ok" }>, Flat<CatalogDecoded<number> & { tag: "ok" }>>,
      true satisfies Same<Flat<Operation<[number], number>>, Flat<Unary<number>>>,
      true satisfies Same<Flat<Operation<[number, number], number>>, Flat<Binary<number>>>,
      // a domain of exact values is a carrier with no list of its members
      true satisfies Same<Flat<Omit<Domain<number>, "exact" | "sample">>, Flat<Omit<Carrier<number>, "exact" | "sample" | "elements">>>,
      true satisfies Carrier<number> extends { sample: (random: infer R) => number } ? (R extends Draw ? true : false) : false,
    ];
    expect(same).toHaveLength(6);
  });
});
