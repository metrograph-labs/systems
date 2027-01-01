/**
 * The visual of each level of the atlas. Each level of `LEVELS` has one lens (`../model/lens.ts`) and one scene. The lens
 * gives one lane on a shared timeline: an event starts on the level at 0 s, and the lane tells when the level acts.
 *
 * Each lane draws a record, which is a law of `@mark1russell7/algebra` with its settings. The settings come from a cell,
 * from a default of real software or from a page of this site. The visual names the record and its sources, and the page prints them. A lane that a page
 * of the lab has comes from the lens of that page, thus the two pages show one law.
 */
import { bgpHold, ethernetWireTime, failoverSpans, propagationTime, silenceDetection, timerOf } from "@mark1russell7/algebra";
import { NF_CONNTRACK_TCP } from "@mark1russell7/machines";
import { format, quantity, valueIn, type Quantity } from "@mark1russell7/quantity";
import { EGRESS_DEFAULTS, EGRESS_LENSES, EGRESS_PRESETS, egressModel, sec, type EgressSettings } from "../model/lenses/egress.ts";
import { MEMORY_LENSES, MEMORY_PRESETS, type MemorySettings } from "../model/lenses/memory.ts";
import { programLane } from "../model/lenses/program.ts";
import { tcpModel } from "../model/lenses/tcp.ts";
import { bandOf, say, sayBand, type Lane, type Lens, type Measured } from "../model/lens.ts";
import { DEFAULTS, bandOfTimer, conntrackValues, type Settings } from "../model/path.ts";
import { FAILOVER_DEFAULTS, failoverOf } from "./failover.ts";
import { MEMORY_SCENE, MEMORY_STORY } from "./host.ts";
import { LEVELS, kernelDoc, levelRank, rfc, type LevelId, type Source } from "./part.ts";
import { PARTS } from "./catalog.ts";
import { REQUEST_SCENE, REQUEST_STORY } from "./request.ts";
import type { Scene } from "./scene.ts";
import type { Story } from "./story.ts";
import { VELOCITY } from "./wire.ts";

/** The settings of the visuals: one value for each knob. The knobs of a lens of the lab keep their names. */
export type LevelSettings = Settings &
  MemorySettings &
  EgressSettings & {
    /** the time until the network sends the frames of the guest to its new host */
    readonly move: Quantity;
    /** the length of the copper cable */
    readonly metres: Quantity;
    /** the hold time of BGP */
    readonly hold: Quantity;
  };

const presetOf = <P extends { readonly id: string }>(presets: readonly P[], id: string): P => {
  const found = presets.find((preset) => preset.id === id);
  if (found === undefined) throw new Error(`no preset has the id ${id}`);
  return found;
};

/** The settings at the start. Each value comes from the record that its visual names. */
export const LEVEL_DEFAULTS: LevelSettings = {
  ...DEFAULTS,
  // the settings of the cells MEM.1 and EQ.1
  ...presetOf(MEMORY_PRESETS, "mem1").settings,
  ...presetOf(EGRESS_PRESETS, "eq1").settings,
  // the deadline of the cell T01.border-off.180
  timeout: quantity(10.5, "s"),
  // the settings of the cell Q2. The host has the same clock
  retries2: 3,
  hz: 250,
  // the setting of the cell T03
  ctEstablished: quantity(5, "s"),
  move: quantity(FAILOVER_DEFAULTS.move, "ms"),
  metres: quantity(100, "m"),
  hold: quantity(180, "s"),
};

// ---------------------------------------------------------------------------------------------
// the lanes that no page of the lab has
// ---------------------------------------------------------------------------------------------

const nanos = (time: Quantity): number => Math.max(0, Math.round(valueIn(time, "s") * 1e9));

/** The header of Ethernet, in bytes. The MTU does not count it. */
const ETHERNET = 14;

const guestLane = (settings: LevelSettings): Lane<"guest"> => {
  const move = nanos(settings.move);
  const lost = failoverSpans([{ at: 0, up: false }], move, move + 1).find((span) => span.path === "lost");
  const band = bandOf(sec(lost?.to ?? 0));
  return {
    id: "guest",
    verdict: "recovers",
    band,
    summary: lost === undefined ? "The network sends each frame to the new host at once." : `The network sends the frames of the guest to its old host until ${sayBand(band)}. These frames are lost.`,
    facts: [{ label: "Frames go to the old host for", value: say(sec((lost?.to ?? 0) - (lost?.from ?? 0))) }],
    marks: [
      { t: sec(0), label: "The guest leaves its old host", kind: "send" },
      { t: band.low, label: "The network sends to the new host", kind: "recover" },
    ],
    measured: [],
    warning: null,
  };
};

const stackLane = (settings: LevelSettings): Lane<"stack"> => {
  const band = bandOfTimer(timerOf(NF_CONNTRACK_TCP, "expire_established", conntrackValues(settings)));
  return {
    id: "stack",
    verdict: band === null ? "silent" : "detects",
    band,
    summary: band === null ? "The entry of the connection does not expire." : `The entry of an idle connection expires at ${say(band.low)}. The kernel removes it at a lookup, or when its worker finds it, up to ${say(band.high)}.`,
    facts: [{ label: "nf_conntrack_tcp_timeout_established", value: say(settings.ctEstablished) }],
    marks: [{ t: sec(0), label: "The last packet of the connection", kind: "send" }, ...(band === null ? [] : [{ t: band.low, label: "The entry expires", kind: "detect" as const }])],
    measured: [],
    warning: null,
  };
};

const cardLane = (settings: LevelSettings): Lane<"card"> => {
  // the card has a pfifo of the default length in front of its ring, thus the rate of the netem of the device does not count
  const model = egressModel({ ...settings, qdisc: "pfifo", packetLimit: EGRESS_DEFAULTS.packetLimit });
  const completions = model.ring?.completions ?? [];
  const [first, last] = [completions[0], completions.at(-1)];
  const base = { id: "card" as const, measured: [], warning: null };
  if (first === undefined || last === undefined) return { ...base, verdict: "silent", band: null, summary: "The card sends no frame.", facts: [], marks: [] };
  const band = bandOf(sec(first.at), sec(last.at));
  const interrupts = new Set(completions.map((completion) => completion.at)).size;
  return {
    ...base,
    verdict: "detects",
    band,
    summary: `The card tells the kernel of its ${model.sent} frames at ${sayBand(band)}. The last frame is on the wire at ${say(sec(model.drain ?? 0))}, thus the kernel learns of it later.`,
    facts: [
      { label: "One frame on the wire", value: say(sec(model.frameTime)) },
      { label: "Interrupts", value: format(quantity(interrupts, "count")) },
      { label: "The most in the ring", value: format(quantity(model.ring?.peak.packets ?? 0, "count")) },
    ],
    marks: [
      { t: sec(0), label: "The burst", kind: "send" },
      ...[...new Set(completions.map((completion) => completion.at))].map((at, n) => ({ t: sec(at), label: `Interrupt ${n + 1}`, kind: "fire" as const })),
    ],
  };
};

const wireLane = (settings: LevelSettings): Lane<"wire"> => {
  const frame = valueIn(settings.mtu, "B") + ETHERNET;
  const travel = propagationTime(valueIn(settings.metres, "m"), VELOCITY.copper);
  const length = ethernetWireTime(frame, Math.max(1, Math.round(valueIn(settings.rate, "B/s"))));
  const band = bandOf(sec(travel), sec(travel + length));
  return {
    id: "wire",
    verdict: "detects",
    band,
    summary: `The first symbol of the frame is at the far end at ${say(band.low)}. The frame and its gap end there at ${say(band.high)}.`,
    facts: [
      { label: "The frame", value: format(quantity(frame, "B")) },
      { label: "Its time on the link", value: say(sec(length)) },
      { label: "The time of the cable", value: say(sec(travel)) },
      { label: "The velocity in the cable", value: `${VELOCITY.copper} of the speed of light` },
    ],
    marks: [{ t: sec(0), label: "The first symbol leaves", kind: "send" }],
    measured: [],
    warning: null,
  };
};

const pathLane = (settings: LevelSettings): Lane<"path"> => {
  const hold = valueIn(settings.hold, "s");
  const found = silenceDetection(bgpHold(hold / 3, hold));
  const band = found === null ? null : bandOf(quantity(found.low, "s"), quantity(found.high, "s"));
  return {
    id: "path",
    verdict: band === null ? "silent" : "detects",
    band,
    summary: band === null ? "The hold time is off, thus the router keeps the route." : `The router drops the routes of the silent neighbour at ${sayBand(band)}. Until then, it sends the packets to that neighbour.`,
    facts: [
      { label: "The hold time", value: say(settings.hold) },
      { label: "A KEEPALIVE each", value: say(quantity(hold / 3, "s")) },
    ],
    marks: [{ t: sec(0), label: "The neighbour goes silent", kind: "send" }, ...(band === null ? [] : [{ t: band.high, label: "The latest end of the hold time", kind: "fire" as const }])],
    measured: [],
    warning: null,
  };
};

// ---------------------------------------------------------------------------------------------
// the visuals
// ---------------------------------------------------------------------------------------------

/** A scene of the page, with its story. Its marks are parts of one level or more. */
export interface LevelView {
  readonly id: "request" | "guest" | "host";
  /** the name on the button */
  readonly label: string;
  readonly question: string;
  readonly scene: Scene;
  readonly story: Story;
}

const guest = failoverOf(FAILOVER_DEFAULTS);

/** The scenes of the page. Together they have a part of each level. */
export const LEVEL_VIEWS: readonly LevelView[] = [
  { id: "request", label: "One request", question: "Which parts does one request go through?", scene: REQUEST_SCENE, story: REQUEST_STORY },
  { id: "guest", label: "A guest", question: "Which parts does the traffic of a guest go through?", scene: guest.scene, story: guest.story },
  { id: "host", label: "The memory of a host", question: "Which parts does one new page go through?", scene: MEMORY_SCENE, story: MEMORY_STORY },
];

/** The visual of one level: its lens, its scene, its record and its sources. */
export interface LevelVisual {
  readonly lens: Lens<LevelSettings, LevelId>;
  readonly view: LevelView["id"];
  /** the event that starts on the level at 0 s */
  readonly event: string;
  /** the record that the lane draws: the law, and the settings at the start */
  readonly record: string;
  readonly sources: readonly Source[];
  /** the page of this site with more about the level, from the root of the site */
  readonly page: { readonly text: string; readonly href: string };
}

/** This function makes the lens of a level. The names of the lane are the names of the level. */
const lensOf = (id: LevelId, knobs: Lens<LevelSettings, LevelId>["knobs"], lane: (settings: LevelSettings) => Lane): Lens<LevelSettings, LevelId> => {
  const level = LEVELS[levelRank(id)]!;
  return { id, names: { title: level.title, label: level.short, short: level.short, term: null }, knobs, lanes: (settings) => [{ ...lane(settings), id }] };
};

const ALGEBRA = "@mark1russell7/algebra";
const MACHINES = "@mark1russell7/machines";

/** The visual of each level, in the order of `LEVELS`. The gauge counts a level with no visual here as a gap. */
export const LEVEL_VISUALS: readonly LevelVisual[] = [
  {
    lens: lensOf("guest", ["move"], guestLane),
    view: "guest",
    event: "The guest moves to a different host.",
    record: `failoverSpans of ${ALGEBRA}. The time of 50 ms is the default of announce-initial in QEMU.`,
    sources: [{ text: "QEMU, migration/options.c", href: "https://qemu.googlesource.com/qemu/+/refs/heads/staging/migration/options.c" }, kernelDoc("networking/net_failover")],
    page: { text: "The path of a guest", href: "atlas/virtual/" },
  },
  {
    lens: lensOf("program", ["timeout", "retries"], programLane),
    view: "request",
    event: "The path drops each packet of a request.",
    record: `The machine DEADLINE_CALL of ${MACHINES}, with the laws of ${ALGEBRA}. The deadline of 10.5 s is the setting of the cell T01.border-off.180, a query behind a black hole.`,
    sources: [{ text: "The cells of PostgreSQL", href: "results/pg/" }],
    page: { text: "The request path", href: "lab/request/" },
  },
  {
    lens: lensOf("socket", ["retries2", "rtt", "hz"], (settings) => tcpModel(settings).layer),
    view: "request",
    event: "The path drops each packet of a request.",
    record: `The machine LINUX_TCP of ${MACHINES}, with the laws of ${ALGEBRA}. The settings are those of the cell Q2, with tcp_retries2 = 3.`,
    sources: [rfc(6298), kernelDoc("networking/ip-sysctl")],
    page: { text: "The request path", href: "lab/request/" },
  },
  {
    lens: lensOf("stack", ["ctEstablished"], stackLane),
    view: "request",
    event: "A connection sends its last packet.",
    record: `The machine NF_CONNTRACK_TCP of ${MACHINES}, with the laws of ${ALGEBRA}. The time-out of 5 s is the setting of the cell T03, and the default of Linux is 5 days. The router of the cell lists its table, thus it removes the entry before the worker does.`,
    sources: [kernelDoc("networking/nf_conntrack-sysctl"), { text: "The cells of topologies", href: "results/topologies/" }],
    page: { text: "The kernel path", href: "atlas/kernel/" },
  },
  {
    lens: lensOf("device", ["train", "shapeRate", "packetLimit"], (settings) => EGRESS_LENSES.device.lanes(settings)[0]!),
    view: "request",
    event: "A program sends a burst of datagrams.",
    record: `netemSchedule of ${ALGEBRA}. The settings are those of the cell EQ.1, and that cell has no record yet.`,
    sources: [{ text: "Linux v7.0, net/sched/sch_netem.c" }],
    page: { text: "The egress queue", href: "lab/egress/" },
  },
  {
    lens: lensOf("host", ["memoryHigh", "pace", "hz"], (settings) => MEMORY_LENSES.throttle.lanes(settings)[0]!),
    view: "host",
    event: "A program starts to touch new memory.",
    record: `memcgThrottle of ${ALGEBRA}. The settings are those of the cell MEM.1, but the clock is the 250 Hz of the cell Q2. The first record of MEM.1 fails, and its cause is not known.`,
    sources: [{ text: "Linux v7.0, mm/memcontrol.c" }, kernelDoc("admin-guide/cgroup-v2")],
    page: { text: "The memory of a cgroup", href: "lab/memory/" },
  },
  {
    lens: lensOf("card", ["train", "rate", "ringSize", "bql", "interruptGap"], cardLane),
    view: "request",
    event: "The driver gives the burst of the device to the card, with no netem.",
    record: `ringSchedule of ${ALGEBRA}. The ring and the interval of the interrupts are the constants of the driver igb. No cell measures them.`,
    sources: [{ text: "Linux v7.0, drivers/net/ethernet/intel/igb/igb.h" }],
    page: { text: "The egress queue", href: "lab/egress/" },
  },
  {
    lens: lensOf("wire", ["mtu", "metres"], wireLane),
    view: "request",
    event: "The first symbol of a full frame goes on a copper cable.",
    record: `ethernetWireTime and propagationTime of ${ALGEBRA}. The velocity is a typical value, not the value of one cable. The cable has the longest length of 1000BASE-T.`,
    sources: [{ text: "IEEE Std 802.3, clause 40" }],
    page: { text: "The wire", href: "atlas/wire/" },
  },
  {
    lens: lensOf("path", ["hold"], pathLane),
    view: "request",
    event: "A router goes silent, and its links stay up.",
    record: `silenceDetection of ${ALGEBRA}. The hold time of 180 s is the default of BGP in FRRouting.`,
    sources: [{ text: "FRRouting documentation, BGP", href: "https://docs.frrouting.org/en/latest/bgp.html" }, rfc(4271, "section 4.4")],
    page: { text: "The faults of the labs", href: "atlas/cells/" },
  },
];

/** A measured value of a level: a cell, and the settings that the cell had. */
export interface LevelRecord {
  readonly level: LevelId;
  /** the knob of the cell, and its value. The page shows the measured value only at this value */
  readonly setting: { readonly knob: "timeout" | "ctEstablished"; readonly seconds: number };
  readonly cell: string;
  /** the median of the runs, in seconds */
  readonly median: number;
  readonly runs: number;
  readonly href: string;
}

/** This function gives the lane of each visual, with the measured values of the cells that have the settings of the page. */
export const levelLanes = (settings: LevelSettings, records: readonly LevelRecord[] = [], visuals: readonly LevelVisual[] = LEVEL_VISUALS): Array<Lane<LevelId>> =>
  visuals.flatMap(({ lens }) =>
    lens.lanes(settings).map((lane) => {
      const own = records.filter((record) => record.level === lane.id && Math.abs(valueIn(settings[record.setting.knob], "s") - record.setting.seconds) < 1e-9);
      const measured = own.map((record): Measured => {
        const at = quantity(record.median, "s");
        return { cell: record.cell, measured: `${say(at)} (median of ${record.runs} runs)`, computed: lane.band === null ? "never" : sayBand(lane.band), href: record.href, at };
      });
      return { ...lane, measured: [...lane.measured, ...measured] };
    }),
  );

/**
 * This function gives the scenes that show each level, for the gauge. A visual shows its level when its lane has a band and
 * a source, and its scene has a part of the level. A level with an empty list is a gap.
 */
export const levelScenes = (visuals: readonly LevelVisual[]): ReadonlyMap<string, readonly string[]> => {
  const levelOf = new Map(PARTS.map((part) => [part.id, part.level]));
  const shows = ({ lens, view, sources }: LevelVisual, level: LevelId): boolean =>
    lens.id === level &&
    sources.length > 0 &&
    lens.lanes(LEVEL_DEFAULTS).some((lane) => lane.band !== null) &&
    LEVEL_VIEWS.some(({ id, scene }) => id === view && scene.nodes.some((node) => levelOf.get(node.part) === level));
  return new Map(LEVELS.map(({ id }) => [id, visuals.filter((visual) => shows(visual, id)).map(({ view }) => view)]));
};
