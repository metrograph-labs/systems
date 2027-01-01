import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { QueueCopy } from "../lib/cell-copy.ts";
import { newestCopy } from "../lib/newest-copy.ts";
import SocketIoResults from "./SocketIoResults.tsx";

const copy = (ranAt: string): QueueCopy => ({
  ranAt,
  workflows: [1],
  kernel: "7.0.0",
  hz: 1000,
  cells: [
    {
      id: "SIO.D2",
      name: "a name",
      why: null,
      result: { decision: "holds", counted: 1, voided: 0, why: "each run", voids: null, first: null, terms: [{ term: "the events that the receiver lost", unit: "count", low: 0, high: 0, values: [0], median: 0, inside: true }] },
    },
    { id: "SIO.D3", name: "a cell with no record", why: null, result: null },
  ],
});

describe("the measured values of the Socket.IO cells", () => {
  it("takes the copy with the last date", () => {
    expect(newestCopy({ "../data/socketio-2027-02-10.json": copy("2027-02-10"), "../data/socketio-2027-01-13.json": copy("2027-01-13") })?.ranAt).toBe("2027-02-10");
  });

  it("shows each term of a copy, and says when a cell or the study has no record", () => {
    expect(renderToStaticMarkup(<SocketIoResults copy={null} />)).toContain("have no record yet");
    const html = renderToStaticMarkup(<SocketIoResults copy={copy("2027-01-13")} />);
    expect(html).toContain("the events that the receiver lost");
    expect(html).toContain("no record");
    expect(html).not.toContain("have no record yet");
  });
});
