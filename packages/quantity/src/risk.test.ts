import { describe, expect, it } from "vitest";
import { add, canonicalUnit, convert, convertible, divide, kindOf, multiply, quantity, whyNotConvertible } from "./index.ts";

/** The unit of a risk to one person in one year. */
const PERSON_YEAR = "micromort/(yr·{person})";

/** A risk has its scale in its unit. The scale is one event, one year, or one person in one year. */
describe("the units of a risk", () => {
  it("gives the deaths of one year from the deaths of one event and the events of one year", () => {
    const year = multiply(quantity(0.1, "{death}/{event}"), quantity(2, "{event}/yr"));
    expect(year.unit).toBe("{death}/yr");
    expect(year.value).toBeCloseTo(0.2, 15);
  });

  it("gives the risk of one person from the deaths of one year and the exposed people", () => {
    const person = divide(quantity(0.2, "{death}/yr"), quantity(100000, "{person}"));
    expect(person.unit).toBe("{death}/(yr·{person})");
    expect(convert(person, PERSON_YEAR).value).toBeCloseTo(2, 12);
    expect(kindOf(PERSON_YEAR)).toBe("frequency");
  });

  it("gives a micromort as a chance of one in a million of a death", () => {
    expect(convert(quantity(1, "micromort"), "{death}").value).toBeCloseTo(1e-6, 20);
    expect(canonicalUnit("micromorts/yr")).toBe("micromort/yr");
  });

  it("keeps the scales apart: a set of risks in two scales does not add", () => {
    expect(convertible("{death}/yr", PERSON_YEAR)).toBe(false);
    expect(whyNotConvertible("{death}/yr", PERSON_YEAR)).toContain("person");
    expect(convertible("{death}/{event}", "{death}/yr")).toBe(false);
    expect(() => add(quantity(1, "{death}/yr"), quantity(1, PERSON_YEAR))).toThrow();
    expect(convertible("micromort/yr", PERSON_YEAR)).toBe(false);
  });
});
