import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EGRESS_PRESETS } from "../model/lenses/egress.ts";
import EgressQueue, { EgressChart } from "./EgressQueue.tsx";

const chart = (id: string): string => {
  const { settings } = EGRESS_PRESETS.find((preset) => preset.id === id)!;
  return renderToStaticMarkup(<EgressChart settings={settings} now={Number.POSITIVE_INFINITY} label="the chart" />);
};
const count = (html: string, name: string): number => html.split(`class="${name}"`).length - 1;

describe("the chart of the egress queue", () => {
  it("has a line in the ring for each sent frame, and the level of the ring, only with a ring", () => {
    expect([count(chart("eq2"), "eq-ring"), count(chart("eq2"), "eq-ring-level")]).toEqual([0, 0]);
    expect([count(chart("ring"), "eq-ring"), count(chart("ring"), "eq-ring-level")]).toEqual([21, 1]);
    expect([count(chart("ring-hidden"), "eq-ring"), count(chart("ring-hidden"), "eq-cross")]).toEqual([40, 0]);
  });

  it("tells the two parts of the time of a frame", () => {
    expect(chart("ring-hidden")).toContain("Datagram 40, burst 1: sent at 0 s, 0 ahead of it, in the ring at 0 s, leaves at 492.2 µs");
    expect(chart("eq1")).toContain("Datagram 1, burst 1: sent at 0 s, 0 ahead of it, leaves at 12.1 ms");
  });

  it("shows no card of the ring for the defaults", () => {
    const html = renderToStaticMarkup(<EgressQueue />);
    expect(html).toContain("The qdisc");
    expect(html).not.toContain("The ring of the NIC");
  });
});
