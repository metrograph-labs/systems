import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import EgressResults from "./EgressResults.tsx";
import { valueText, type QueueCopy } from "../lib/cell-copy.ts";
import { newestCopy } from "../lib/newest-copy.ts";

const copy = (ranAt: string): QueueCopy => ({
  ranAt,
  workflows: [1],
  kernel: "7.0.0",
  hz: 1000,
  cells: [
    {
      id: "EQ.1",
      name: "a name",
      why: null,
      result: { decision: "holds", counted: 1, voided: 0, why: "each datagram", voids: null, first: null, terms: [{ term: "the last departure", unit: "s", low: 0.1, high: 0.2, values: [0.1212], median: 0.1212, inside: true }] },
    },
  ],
});

describe("the measured values of the egress cells", () => {
  it("takes the copy with the last date", () => {
    expect(newestCopy({})).toBeNull();
    expect(newestCopy({ "../data/egress-2027-01-02.json": copy("2027-01-02"), "../data/egress-2026-12-30.json": copy("2026-12-30") })?.ranAt).toBe("2027-01-02");
  });

  it("shows each term of a copy, and says when no cell has a record", () => {
    expect(renderToStaticMarkup(<EgressResults copy={null} />)).toContain("have no record yet");
    const html = renderToStaticMarkup(<EgressResults copy={copy("2027-01-02")} />);
    expect(html).toContain("the last departure");
    expect(html).toContain("121.2 ms");
  });

  it("keeps the parts of a millisecond of a time below 1 s", () => {
    expect([0, 0.0001, 0.002, 0.0201345, 3.08198].map((time) => valueText("s", time))).toEqual(["0 s", "0.1 ms", "2 ms", "20.13 ms", "3.08 s"]);
  });
});
