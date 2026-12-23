import { checkDots, dotsPicture, type Dots } from "@mark1russell7/visuals/charts/dots";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DetectionPauses, DetectionTimes, pauseRows, timeRows } from "./DetectionSweep.tsx";
import { rowsData } from "./RowsChart.tsx";
import StallBand, { stallBands, stallData } from "./StallBand.tsx";

/** The width of a chart on the server, before the browser measures it. */
const WIDTH = 640;

/** This function gives the center of each circle that a pointer or the keyboard can select, in the sequence of the page. */
const centers = (html: string): readonly (readonly [number, number])[] =>
  [...html.matchAll(/<circle class="sy-run(?:-hollow)?" cx="([\d.]+)" cy="([\d.]+)" r="4" tabindex="0"/g)].map((match) => [Number(match[1]), Number(match[2])] as const);

const placesOf = (data: Dots, max: number): readonly (readonly [number, number])[] => dotsPicture(data, WIDTH, { values: { min: 0, max } }).dots.map((dot) => [dot.x, dot.y] as const);

describe("the charts of rows use the dot plot of visuals", () => {
  it("puts each dot of the pauses at the place that the dot plot gives", () => {
    const places = placesOf(rowsData(pauseRows()), 10);
    expect(places).toHaveLength(70);
    expect(centers(renderToString(<DetectionPauses />))).toEqual(places);
  });

  it("puts each dot of the failure times at the place that the dot plot gives", () => {
    const places = placesOf(rowsData(timeRows()), 8);
    expect(places).toHaveLength(16);
    expect(centers(renderToString(<DetectionTimes />))).toEqual(places);
  });

  it("gives the dot plot data with no fault", () => {
    for (const data of [rowsData(timeRows()), rowsData(pauseRows()), stallData(stallBands(), "whole"), stallData(stallBands(), "top")]) expect(checkDots(data)).toEqual([]);
  });
});

describe("the stall band as a dot plot", () => {
  it("has a row before and a row after for each mode, with the band of each", () => {
    const { rows, dots, hidden } = stallData(stallBands(), "whole");
    expect(rows.map((row) => row.name)).toEqual(["iptables, before", "iptables, after", "ipvs, before", "ipvs, after", "nftables, before", "nftables, after", "cilium, before", "cilium, after"]);
    expect(rows.map((row) => row.band?.high)).toEqual([1503, 1542, 1503, 1542, 1503, 1542, 1503, 1542]);
    expect(rows.map((row) => row.note)).toEqual([undefined, undefined, undefined, undefined, undefined, undefined, "1,507: 4 over its band", undefined]);
    expect([dots.length, hidden]).toEqual([24, 0]);
  });

  it("cuts the bands at the start of the top end, and tells the count of the runs below it", () => {
    const { rows, dots, hidden, values } = stallData(stallBands(), "top");
    expect(dots.map((dot) => dot.value)).toEqual([1502, 1497, 1498, 1502, 1503, 1507]);
    expect(hidden).toBe(18);
    expect(rows.every((row) => row.band?.low === 1400 && row.edges === "high")).toBe(true);
    expect(dotsPicture({ rows, dots }, WIDTH, { values }).axis.min).toBe(1400);
  });

  it("renders the two rows of a mode, and one cross for the run out of its band", () => {
    const html = renderToString(<StallBand />);
    expect(html).toContain("cilium, before");
    expect(html).toContain("cilium, after");
    // the chart and the legend
    expect(html.match(/class="sy-stall-miss"/g)).toHaveLength(2);
  });
});
