/**
 * Each drawn band of the page of the levels and of the whole path is the result of `@mark1russell7/algebra`. The test reads
 * the bands from the HTML of the two components: the text of each band, and its place on the axis. It computes the same bands from the laws and
 * the machine documents, and it does not use the models of the site. Thus a changed number in a model, in a setting or in
 * the drawing fails here.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  acceptQueueHeld,
  bgpHold,
  ethernetWireTime,
  failoverSpans,
  firings,
  memcgThrottle,
  netemSchedule,
  portSearchSpan,
  propagationTime,
  recovery,
  ringSchedule,
  silenceDetection,
  timerBand,
  timerOf,
  udpFrameLength,
  type KnobValues,
} from "@mark1russell7/algebra";
import { DEADLINE_CALL, LINUX_TCP, NF_CONNTRACK_TCP } from "@mark1russell7/machines";
import { quantity, valueIn, type Extent, type Quantity } from "@mark1russell7/quantity";
import { CELLS } from "../atlas/cells.ts";
import { LEVEL_RECORDS } from "../atlas/level-records.ts";
import { LEVEL_DEFAULTS, levelLanes } from "../atlas/levels.ts";
import { LEVELS, type LevelId } from "../atlas/part.ts";
import { bandOf, finite, sayBand, type Band, type Lane } from "../model/lens.ts";
import { STAGES, WHOLE_PRESETS, wholePath, type WholeSettings } from "../model/whole-path.ts";
import AtlasLevels from "./AtlasLevels.tsx";
import { Timeline, axisOf, type FaultSpan } from "./Lens.tsx";
import WholePath from "./WholePath.tsx";

// ---------------------------------------------------------------------------------------------
// the bands of the drawing
// ---------------------------------------------------------------------------------------------

/** A band as text, with the place of its two ends on the drawing. */
interface Drawn {
  readonly title: string;
  readonly band: string;
  readonly x: number;
  readonly width: number;
}

/** The axis of a page: its lanes, its fault and its least end. */
interface Page {
  readonly lanes: readonly Lane[];
  readonly fault: FaultSpan | null;
  readonly least?: Quantity;
}

/** This function draws lanes that are not the lanes of the page, to show that a wrong band fails. */
const drawingOf = (page: Page, titleOf: (id: string) => string): string =>
  renderToStaticMarkup(
    <Timeline lanes={page.lanes} names={(id) => ({ title: titleOf(id), label: "", short: "", term: null })} fault={page.fault} scale="log" progress={1} {...(page.least === undefined ? {} : { least: page.least })} label="the bands" />,
  );

/** This function reads each band of a drawing, in the order of the lanes. */
const drawnBands = (html: string): Drawn[] =>
  [...html.matchAll(/<g class="rp-band[^"]*"[^>]*><rect x="([^"]+)"[^>]* width="([^"]+)"[^>]*><title>([^<]+): ([^<:]+)<\/title>/g)].map(([, x, width, title, band]) => ({ title: title!, band: band!, x: Number(x), width: Number(width) }));

type Expected = readonly [title: string, band: Band];

/** This function gives the bands that the drawing must have. The axis comes from the lanes, and the places come from the expected bands. */
const placed = (expected: readonly Expected[], page: Page, html: string): Drawn[] => {
  const width = Number(/<svg width="([^"]+)"/.exec(html)![1]);
  const [gutter, right] = [width < 560 ? 64 : 104, 14];
  const axis = axisOf(page.lanes, page.fault?.end ?? null, "log", page.least);
  const X = (time: Quantity): number => gutter + (width - gutter - right) * axis.x(valueIn(time, "s"));
  return expected.map(([title, band]) => ({ title, band: sayBand(band), x: X(band.low), width: Math.max(X(band.high) - X(band.low), 3) }));
};

/** This function compares the bands in the HTML of a page with the expected bands. */
const compare = (html: string, page: Page, expected: readonly Expected[]): void => {
  const drawn = drawnBands(html);
  // the reader of the drawing finds each band
  expect(drawn).toHaveLength(html.split('class="rp-band').length - 1 - html.split('class="rp-band-label"').length + 1);
  const wanted = placed(expected, page, html);
  expect(drawn.map(({ title, band }) => [title, band])).toEqual(wanted.map(({ title, band }) => [title, band]));
  drawn.forEach((each, n) => {
    expect(each.x, `the start of ${each.title}`).toBeCloseTo(wanted[n]!.x, 3);
    expect(each.width, `the width of ${each.title}`).toBeCloseTo(wanted[n]!.width, 3);
  });
};

// ---------------------------------------------------------------------------------------------
// the laws
// ---------------------------------------------------------------------------------------------

const S = (value: number): Quantity => quantity(value, "s");
const secondsOf = (extent: Extent | { readonly unknown: string } | undefined): number => {
  if (extent === undefined || !finite(extent)) throw new Error("the time is not known");
  return valueIn(extent, "s");
};
const bandAt = (low: number, high = low): Band => bandOf(S(low), S(high));
const plus = (band: Band, low: number, high = low): Band => bandAt(valueIn(band.low, "s") + low, valueIn(band.high, "s") + high);
const timer = (bounds: ReturnType<typeof timerOf>): Band => {
  const band = timerBand(bounds);
  if ("unknown" in band) throw new Error("the band is not known");
  return bandAt(secondsOf(band.low), secondsOf(band.high));
};
const valuesOf =
  (given: Readonly<Record<string, Quantity>>, knobs: Readonly<Record<string, { readonly default: number | null; readonly unit: string | null }>>): KnobValues =>
  (name) => {
    const knob = knobs[name];
    return given[name] ?? (knob === undefined || knob.default === null ? undefined : quantity(knob.default, knob.unit ?? "count"));
  };
const tcp = (given: Readonly<Record<string, Quantity>>): KnobValues => valuesOf(given, LINUX_TCP.knobs);

/** This function gives the give-up of TCP from the send: the give-up counts from the first retransmission, after the loss probe. */
const giveUp = (knobs: KnobValues): Band => plus(timer(timerOf(LINUX_TCP, "retrans_giveup", knobs)), secondsOf(firings(LINUX_TCP, "retransmit", knobs, { count: 2 })[1]!.at));

/** The growth of one program in a cgroup: the reclaims of the cache, the sleeps and the kill. Each charge is 64 pages. */
interface Growth {
  readonly reclaim: Band | null;
  readonly sleeps: Band | null;
  readonly kill: number | null;
  readonly end: number;
}
const growthOf = (settings: { readonly pages: number; readonly high: number; readonly max: number; readonly cache: number; readonly pace: number; readonly hz: number }): Growth => {
  const { pages, high, max, hz } = settings;
  const limit = Math.min(high, max);
  // the other pages of the cgroup of the cells
  let usage = 2000 + settings.cache;
  let [cache, grown, time] = [settings.cache, 0, 0];
  const reclaims: number[] = [];
  const sleeps: Array<readonly [from: number, to: number]> = [];
  while (grown < pages) {
    const want = Math.min(64, pages - grown);
    time += (want * 4096) / settings.pace;
    if (usage + want > limit && cache > 0) {
      const freed = Math.min(64, cache);
      cache -= freed;
      usage -= freed;
      reclaims.push(time);
    }
    const got = Math.min(want, max - usage);
    if (got <= 0) return { reclaim: reclaims.length === 0 ? null : bandAt(reclaims[0]!, reclaims.at(-1)), sleeps: sleeps.length === 0 ? null : bandAt(sleeps[0]![0], sleeps.at(-1)![1]), kill: time, end: time };
    const debt = got < want ? got : 64;
    grown += got;
    usage += got;
    if (usage > high) {
      const { jiffies } = memcgThrottle([{ usage: usage - debt, high }], 1, hz, debt);
      if (jiffies > 0) {
        sleeps.push([time, time + jiffies / hz]);
        time += jiffies / hz;
      }
    }
  }
  return { reclaim: reclaims.length === 0 ? null : bandAt(reclaims[0]!, reclaims.at(-1)), sleeps: sleeps.length === 0 ? null : bandAt(sleeps[0]![0], sleeps.at(-1)![1]), kill: null, end: time };
};

const MIB = 1024 * 1024;
const burst = (frames: number) => Array.from({ length: frames }, () => ({ at: 0, length: udpFrameLength(1472) }));
/** the ring of `igb`: 256 descriptors, and an interrupt each 162 µs */
const IGB = { limit: 1000, descriptors: 256, interval: 162_000, bql: {} };

// ---------------------------------------------------------------------------------------------
// the levels
// ---------------------------------------------------------------------------------------------

/** The band of each level, from the laws and from the settings of its record, written here as numbers. */
const levelBands = (): Record<LevelId, Band> => {
  const lost = failoverSpans([{ at: 0, up: false }], 50e6, 100e6).find((span) => span.path === "lost")!;
  const netem = netemSchedule(burst(10), { rate: 1e6 / 8, latency: 0, limit: 1000 }).map((outcome) => (outcome.kind === "sent" ? outcome.at : 0));
  const completions = ringSchedule(burst(10), { ...IGB, rate: 1e9 / 8 }).completions.map(({ at }) => at);
  const travel = propagationTime(100, 0.68);
  const silence = silenceDetection(bgpHold(60, 180))!;
  return {
    guest: bandAt(lost.to / 1e9),
    program: timer(timerOf(DEADLINE_CALL, "deadline", valuesOf({ timeout: S(10.5) }, DEADLINE_CALL.knobs))),
    socket: giveUp(tcp({ tcp_retries2: quantity(3, "count"), rtt: S(0.001), hz: quantity(250, "Hz") })),
    stack: timer(timerOf(NF_CONNTRACK_TCP, "expire_established", valuesOf({ nf_conntrack_tcp_timeout_established: S(5) }, NF_CONNTRACK_TCP.knobs))),
    device: bandAt(Math.max(...netem) / 1e9),
    host: growthOf({ pages: 28_400, high: 25_600, max: Number.POSITIVE_INFINITY, cache: 0, pace: 100 * MIB, hz: 250 }).sleeps!,
    card: bandAt(Math.min(...completions) / 1e9, Math.max(...completions) / 1e9),
    wire: bandAt(travel / 1e9, (travel + ethernetWireTime(1514, 1e9 / 8)) / 1e9),
    path: bandAt(silence.low, silence.high),
  };
};
const titleOfLevel = (id: string): string => LEVELS.find((level) => level.id === id)!.title;
const expectedLevels = (): Expected[] => {
  const bands = levelBands();
  return LEVELS.map(({ id, title }) => [title, bands[id]]);
};

const levelsPage = (lanes: readonly Lane[]): Page => ({ lanes, fault: null, least: S(0.0001) });

describe("the bands of the levels", () => {
  it("are the results of the algebra, one for each level", () => {
    const html = renderToStaticMarkup(<AtlasLevels records={LEVEL_RECORDS} open={() => undefined} />);
    compare(html, levelsPage(levelLanes(LEVEL_DEFAULTS, LEVEL_RECORDS)), expectedLevels());
  });

  it.each(LEVELS.map(({ id }) => id))("fail the comparison for a changed number of the level %s", (id) => {
    const lanes = levelLanes(LEVEL_DEFAULTS, LEVEL_RECORDS).map((lane) => (lane.id !== id || lane.band === null ? lane : { ...lane, band: plus(lane.band, 0, valueIn(lane.band.high, "s") * 0.1) }));
    const page = levelsPage(lanes);
    expect(() => compare(drawingOf(page, titleOfLevel), page, expectedLevels())).toThrow();
  });

  it("have the measured median of a cell in the band of its prediction, and the band of the stack holds its median", () => {
    const lanes = levelLanes(LEVEL_DEFAULTS, LEVEL_RECORDS);
    for (const record of LEVEL_RECORDS) {
      const [low, high] = CELLS.cells.find(({ name }) => name === record.cell)!.band!;
      expect(record.median).toBeGreaterThanOrEqual(low);
      expect(record.median).toBeLessThanOrEqual(high);
    }
    const stack = lanes.find((lane) => lane.id === "stack")!;
    const median = valueIn(stack.measured[0]!.at!, "s");
    expect([valueIn(stack.band!.low, "s") <= median, median <= valueIn(stack.band!.high, "s")]).toEqual([true, true]);
  });

  it("have a measured dot only at the settings of the cell", () => {
    const measured = (settings: typeof LEVEL_DEFAULTS): string[] => levelLanes(settings, LEVEL_RECORDS).flatMap((lane) => (lane.measured.length === 0 ? [] : [lane.id]));
    expect(measured(LEVEL_DEFAULTS)).toEqual(["program", "socket", "stack"]);
    expect(measured({ ...LEVEL_DEFAULTS, timeout: S(10), retries2: 4, ctEstablished: S(6) })).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// the whole path
// ---------------------------------------------------------------------------------------------

const settingsOf = (id: string): WholeSettings => WHOLE_PRESETS.find((preset) => preset.id === id)!.settings;
const KNOBS = { rtt: S(0.001), hz: quantity(1000, "Hz") };
const CACHE = (60 * MIB) / 4096;
const client = growthOf({ pages: (150 * MIB) / 4096, high: Number.POSITIVE_INFINITY, max: (200 * MIB) / 4096, cache: CACHE, pace: 1000 * MIB, hz: 1000 });

/** Each preset starts with these bands: the page cache, and then the hold of the port from the end of the growth. */
const MEMORY: readonly Expected[] = [["The page cache", client.reclaim!]];
const HOLD: Expected = ["The held port", plus(timer(timerOf(LINUX_TCP, "time_wait", tcp(KNOBS))), client.end)];
const HALF = 0.0005;
/** the first accept of the target, and the end of the partition, in seconds. Their notes on the page have the same numbers */
const [ACCEPT_AT, HEAL] = [2.5, 3.5];

/** This function gives the bands of the request behind a black hole, from its start. The deadline is 10 s, and Linux has its defaults. */
const blackHole = (start: Band): Expected[] => {
  const [low, high] = [valueIn(start.low, "s"), valueIn(start.high, "s")];
  const end = plus(giveUp(tcp(KNOBS)), low, high);
  return [["The program", plus(timer(timerOf(DEADLINE_CALL, "deadline", valuesOf({ timeout: S(10) }, DEADLINE_CALL.knobs))), low, high)], ["The socket", end], ["TCP", end]];
};

/** The last frame of the burst of 40 frames on the link of 1 Gbit/s, in seconds. */
const drained = Math.max(...ringSchedule(burst(40), { ...IGB, rate: 1e9 / 8 }).outcomes.map((outcome) => (outcome.kind === "sent" ? outcome.ends : 0))) / 1e9;

/** This function gives the first firing of a ladder that reaches the target after its accept, with the sums of its bounds. The times count from the start of the ladder. */
const firstAfter = (timerName: string, knobs: KnobValues, from: number, open: number): Band => {
  let [early, late] = [0, 0];
  for (const firing of firings(LINUX_TCP, timerName, knobs, { count: 20 })) {
    const bounds = timerOf(LINUX_TCP, timerName, knobs, firing.fired);
    early += secondsOf(bounds.early);
    late += secondsOf(bounds.lateness);
    const at = from + secondsOf(firing.at);
    if (at >= open) return bandAt(at - early, at + late);
  }
  throw new Error("no firing comes after the accept");
};

const expectedOf: Record<string, () => Expected[]> = {
  defaults: () => {
    const nic = client.end + 2 * HALF;
    return [...MEMORY, HOLD, ["The device", bandAt(nic + drained)], ...blackHole(bandAt(nic + drained))];
  },
  oom: () => {
    const growth = growthOf({ pages: (250 * MIB) / 4096, high: (180 * MIB) / 4096, max: (200 * MIB) / 4096, cache: CACHE, pace: 1000 * MIB, hz: 1000 });
    return [["The page cache", growth.reclaim!], ["The throttle", growth.sleeps!], ["The pressure", growth.sleeps!], ["The OOM killer", bandAt(growth.kill!)]];
  },
  // one connect each 10 ms holds its port, and an even range gives each of its ports
  ports: () => [...MEMORY, ["The search for a local port", bandAt(client.end + portSearchSpan(16) * 0.01)]],
  // the SYN is at the target after one half of the round trip
  syn: () => [...MEMORY, HOLD, ["The accept queue", bandAt(client.end + HALF)], ["A SYN at a full queue", plus(timer(timerOf(LINUX_TCP, "syn_giveup", tcp(KNOBS))), client.end)]],
  // the queue has room for one of the three connects, thus the second final ACK overflows, and the reset takes one half of the round trip
  abort: () => {
    expect(acceptQueueHeld(4, 4096) - 4).toBe(1);
    return [...MEMORY, HOLD, ["The accept queue", bandAt(client.end + 3 * HALF)], ["A final ACK at a full queue", bandAt(client.end + 4 * HALF)]];
  },
  drain: () => {
    const { ready, bands } = drain();
    return [...bands, ...blackHole(ready)];
  },
  nic: () => {
    const nic = client.end + 2 * HALF;
    const outcomes = netemSchedule(burst(20), { rate: 1e6 / 8, latency: 0, limit: 10 });
    const last = Math.max(...outcomes.map((outcome) => (outcome.kind === "sent" ? outcome.at : 0))) / 1e9;
    // the frame after the tenth drops at its send
    expect(outcomes.findIndex((outcome) => outcome.kind === "dropped")).toBe(10);
    return [...MEMORY, HOLD, ["The qdisc", bandAt(nic)], ["The device", bandAt(nic + last)], ...blackHole(bandAt(nic + last))];
  },
  partition: () => {
    const { ready, bands } = drain();
    const back = recovery(LINUX_TCP, "retransmit", tcp(KNOBS), S(HEAL));
    if ("unknown" in back) throw new Error("the recovery is not known");
    const reply = bandAt(secondsOf(back.low) + valueIn(ready.low, "s"), secondsOf(back.high) + valueIn(ready.high, "s"));
    return [...bands, ["The program", reply], ["The socket", reply], ["TCP", reply]];
  },
};

/** This function gives the bands of a queue that drains: the target sends its SYN-ACK again after the accept, and the answer of the client finds a place. */
const drain = (): { readonly ready: Band; readonly bands: Expected[] } => {
  const open = ACCEPT_AT;
  const synAck = plus(firstAfter("synack_retransmit", tcp(KNOBS), HALF, open - 2 * HALF), 2 * HALF);
  // the client also sends its data again, and the first segment after the accept wins
  const data = plus(firstAfter("retransmit", tcp(KNOBS), 2 * HALF, open - HALF), HALF);
  const own = valueIn(synAck.low, "s") < valueIn(data.low, "s") ? synAck : data;
  const place = plus(own, client.end);
  const ready = plus(place, drained);
  return { ready, bands: [...MEMORY, HOLD, ["The accept queue", bandAt(client.end + 3 * HALF)], ["A final ACK at a full queue", place], ["The device", ready]] };
};

const TITLES = new Map(STAGES.flatMap((stage) => stage.lenses.map((lens) => [`${stage.id} ${lens.id}`, lens.names.title])));
/** This function gives the lanes and the fault of a story, with an id for each stage. Two stages have a lane of the program. */
const pageOfStory = (settings: WholeSettings): Page => {
  const { stages, fault } = wholePath(settings);
  return { lanes: stages.flatMap(({ stage, lanes }) => lanes.map((lane) => ({ ...lane, id: `${stage.id} ${lane.id}` }))), fault: fault === null ? null : { label: "", start: fault.start, end: fault.end } };
};

describe("the bands of the whole path", () => {
  it("has an expectation for each preset", () => {
    expect(Object.keys(expectedOf).sort()).toEqual(WHOLE_PRESETS.map(({ id }) => id).sort());
  });

  // the ladder fires at the same time after an accept at 2.5 s and at 2.6 s, thus the bands do not hold the accept
  it("has the accept and the partition of the notes", () => {
    for (const id of ["drain", "partition"]) expect(valueIn(settingsOf(id).acceptAt, "s")).toBe(ACCEPT_AT);
    expect(valueIn(settingsOf("partition").heal, "s")).toBe(HEAL);
    const noteOf = (id: string): string => WHOLE_PRESETS.find((preset) => preset.id === id)!.note;
    expect(noteOf("drain")).toContain(`accepts at ${ACCEPT_AT} s`);
    expect(noteOf("partition")).toContain(`a partition of ${HEAL} s`);
  });

  it.each(WHOLE_PRESETS.map(({ id }) => id))("%s: are the results of the algebra", (id) => {
    compare(renderToStaticMarkup(<WholePath start={id} />), pageOfStory(settingsOf(id)), expectedOf[id]!());
  });

  it.each(WHOLE_PRESETS.map(({ id }) => id))("%s: fail the comparison for a changed number of each band", (id) => {
    const { lanes, fault } = pageOfStory(settingsOf(id));
    for (const changed of lanes.filter((lane) => lane.band !== null)) {
      const wrong = lanes.map((lane) => (lane !== changed ? lane : { ...lane, band: plus(lane.band!, 0, 0.1 * valueIn(lane.band!.high, "s")) }));
      const page = { lanes: wrong, fault };
      expect(() => compare(drawingOf(page, (lane) => TITLES.get(lane)!), page, expectedOf[id]!()), changed.id).toThrow();
    }
  });
});
