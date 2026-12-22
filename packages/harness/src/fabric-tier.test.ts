import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  FABRIC_RECORD_FORMAT,
  FABRIC_SINK_SCRIPT,
  FABRIC_STREAM_IMAGE,
  FABRIC_STREAM_SCRIPT,
  FABRIC_TIER_FAULTS,
  arrivalOf,
  fabricFaultProblems,
  fabricRecordProblems,
  fabricStreamOf,
  openFabricLab,
  runFabricFault,
  type FabricArrival,
  type FabricControl,
  type FabricFault,
  type FabricRecord,
  type FabricTierLab,
} from "./fabric-tier.ts";
import { FRR_IMAGE } from "./fabric.ts";
import { LAN_ROUTER, SAMPLE_LAN, lanReach, lanRecordProblems, openLanLab, runLanFault, type LanControl, type LanFault, type LanLab } from "./lan.ts";
import type { BuildRecord } from "./image.ts";
import { DIRTY } from "./pins.ts";

/**
 * The fabric tier on containerlab, opt-in: `HARNESS_FABRIC=1`. It needs Docker, containerlab and sudo, thus only the
 * workflow `fabric.yml` starts it. `HARNESS_FABRIC_OUT` names a folder for the record of each case.
 */
const RUN = process.env["HARNESS_FABRIC"] === "1";
const OUT = process.env["HARNESS_FABRIC_OUT"] || undefined;

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const TAG = "loom-harness:0123456789ab";
const BUILD: BuildRecord = { tag: TAG, bases: [`alpine:3.23@sha256:${"a".repeat(64)}`], locks: {}, versions: {} };

/** One case of the self-test: a fault, and the result that the gate expects, as data. */
interface SelfTest {
  readonly name: string;
  readonly fault: FabricFault | FabricControl;
  /** The longest interval in ms between two datagrams must be this time or less. */
  readonly longestMax?: number;
  /**
   * The longest interval must be this time or more. It must also be in the silence with a margin of 150 ms: two
   * intervals of the stream and 50 ms for the transit and the stamps.
   */
  readonly gapMin?: number;
  /** The count of the lost datagrams must be this count or more: the client sends through the silence. */
  readonly lostMin?: number;
  /** `none`: no route changes. `move`: each leaf moves to spine2. `flap`: each leaf moves, then comes back to spine1. */
  readonly routes: "none" | "move" | "flap";
  /** The time of each move in ms after the start of the silence, as a range. */
  readonly away?: readonly [number, number];
  /** The rules of the silence must drop the BGP packets to spine1 and the stream through it. */
  readonly drops?: boolean;
  /** A datagram must arrive after the later move and before the clear: the stream goes through spine2. */
  readonly resumed?: boolean;
  /** After the start of the clear, each interval between two datagrams must be this time or less. */
  readonly afterClearMax?: number;
  /** `same`: no session changes. `spine1-down`: each leaf has one session up. `back`: the session to spine1 comes back. */
  readonly sessions: "same" | "spine1-down" | "back";
}

/**
 * The self-test as data. The BGP timers are keepalive 2 s and hold 6 s, with no BFD.
 *
 * - The control and the end of each window permit 200 ms with no datagram: four intervals of the stream. A hosted runner
 *   delays a timer of Node.js by some ms, not by four intervals.
 * - A stall of 2 s is under the hold time, thus no route changes. The gap is the silence: 2000 ms less 50 ms for the
 *   transit and the stamps.
 * - A blackhole moves each leaf when its hold timer expires. The last keepalive arrived 0 s to 2 s before the silence,
 *   thus the expiry comes 4 s to 6 s after it. The install of the route by zebra adds less than 100 ms.
 * - A return replaces the route of a leaf with a route through spine1, which already holds the far network. Only the
 *   resolution of the neighbour on the new link delays a datagram, by some ms. Thus 300 ms is a wide bound.
 */
const SELF_TEST: readonly SelfTest[] = [
  {
    name: "the control: no gap over 200 ms, and no route change",
    fault: { kind: "none", ms: 3_000 },
    longestMax: 200,
    routes: "none",
    sessions: "same",
  },
  {
    name: "a stall of 2 s, under the hold time of 6 s: a gap of 1.95 s or more, and no route change",
    fault: { kind: "stall", ms: 2_000 },
    gapMin: 1_950,
    lostMin: 30,
    routes: "none",
    drops: true,
    sessions: "same",
  },
  {
    name: "a blackhole: each leaf moves in 4.0 s to 6.1 s, and the stream goes on through spine2 before the clear",
    fault: { kind: "blackhole" },
    routes: "move",
    away: [4_000, 6_100],
    drops: true,
    resumed: true,
    sessions: "spine1-down",
  },
  {
    name: "a route flap: each leaf moves and comes back to spine1, and the stream goes on",
    fault: { kind: "route-flap" },
    routes: "flap",
    away: [4_000, 6_100],
    drops: true,
    resumed: true,
    afterClearMax: 300,
    sessions: "back",
  },
];

/** At the end of each window, the last datagram is this time in ms or less before the end: the stream goes on. */
const END_MAX = 200;

/** This function gives each difference between the record of a case and the result that the case expects. */
const selfTestProblems = (record: FabricRecord, expected: SelfTest): string[] => {
  const problems: string[] = [];
  const { stream, injector, leaves, sessions } = record;
  if (stream.received === 0 || stream.last === null) return ["no datagram of the stream arrived in the window"];
  if (record.window - stream.last > END_MAX) problems.push(`the last datagram arrived ${record.window - stream.last} ms before the end of the window, not ${END_MAX} ms or less`);
  if (expected.longestMax !== undefined && stream.longest > expected.longestMax) {
    problems.push(`the longest interval of the stream is ${stream.longest} ms, not ${expected.longestMax} ms or less`);
  }
  if (expected.gapMin !== undefined) {
    if (stream.longest < expected.gapMin) problems.push(`the longest interval of the stream is ${stream.longest} ms, not ${expected.gapMin} ms or more`);
    const { silence, clear } = injector;
    if (silence === null || clear === null) problems.push("the record has no silence and no clear");
    else if (stream.longest > clear.t1 - silence.t0 + 150) problems.push(`the longest interval of the stream is ${stream.longest} ms, longer than the silence and 150 ms`);
  }
  if (expected.lostMin !== undefined && stream.lost < expected.lostMin) problems.push(`the stream lost ${stream.lost} datagrams, not ${expected.lostMin} or more`);
  for (const leaf of leaves) {
    if (expected.routes === "none" && leaf.changes !== 0) problems.push(`${leaf.leaf} changed its route ${leaf.changes} times, not 0`);
    if (expected.routes !== "none") {
      const [low, high] = expected.away ?? [0, Number.POSITIVE_INFINITY];
      if (leaf.away === null) problems.push(`${leaf.leaf} did not move to spine2`);
      else if (leaf.away < low || leaf.away > high) problems.push(`${leaf.leaf} moved ${leaf.away} ms after the silence, not ${low} ms to ${high} ms`);
    }
    if (expected.routes === "flap") {
      if (leaf.back === null) problems.push(`${leaf.leaf} did not come back to spine1`);
      const last = record.routes.filter((route) => route.leaf === leaf.leaf && !route.deleted).at(-1);
      if (last?.dev !== "eth1") problems.push(`the last route of ${leaf.leaf} is not through spine1: ${JSON.stringify(last)}`);
    }
  }
  if (expected.drops === true) {
    const drops = injector.drops;
    if (drops === null) problems.push("the injector has no rules of a silence");
    else if (!(drops.input > 0 && drops.forward > 0)) problems.push(`the silence dropped ${drops.input} packets to spine1 and ${drops.forward} through it, not more than 0 of each`);
  }
  if (expected.resumed === true && record.resumed === null) problems.push("no datagram arrived after the later move and before the clear");
  if (expected.afterClearMax !== undefined) {
    const clear = injector.clear;
    const late = clear === null ? [] : stream.gaps.filter((gap) => gap.at >= clear.t0 && gap.ms > expected.afterClearMax!);
    if (clear === null) problems.push("the record has no clear");
    for (const gap of late) problems.push(`the stream stopped for ${gap.ms} ms at ${gap.at} ms, after the clear`);
  }
  for (const [leaf, before] of Object.entries(sessions.before)) {
    const after = sessions.after[leaf];
    if (after === undefined) {
      problems.push(`${leaf} has no sessions at the end`);
      continue;
    }
    if (expected.sessions === "same" && (after.up !== 2 || after.established !== before.established)) {
      problems.push(`the sessions of ${leaf} changed: ${JSON.stringify(before)} then ${JSON.stringify(after)}`);
    }
    if (expected.sessions === "spine1-down" && after.up !== 1) problems.push(`${leaf} has ${after.up} sessions up in the blackhole, not 1`);
    if (expected.sessions === "back" && (after.up !== 2 || after.established <= before.established)) {
      problems.push(`the session of ${leaf} to spine1 did not come back: ${JSON.stringify(before)} then ${JSON.stringify(after)}`);
    }
  }
  return problems;
};

/** This function gives a record of a fault that did nothing: the stream goes on, and no route or session changes. */
const noOpRecord = (fault: FabricFault | FabricControl): FabricRecord => {
  const arrivals: FabricArrival[] = Array.from({ length: 200 }, (_, seq) => ({ seq, t: seq * 50e6 }));
  const sessions = { leaf1: { up: 2, established: 1 }, leaf2: { up: 2, established: 1 } };
  return {
    format: FABRIC_RECORD_FORMAT,
    fault,
    at: "2026-12-02T00:00:00.000Z",
    code: { commit: COMMIT, dirty: false },
    substrate: {} as FabricRecord["substrate"],
    image: { tag: TAG, build: BUILD },
    frr: { image: FRR_IMAGE, digest: "sha256:" },
    stream: { ...fabricStreamOf(arrivals, 0, 9_950e6), image: FABRIC_STREAM_IMAGE, port: 9000 },
    containerlab: "0.82.0",
    timers: { keepaliveS: 2, holdS: 6, bfd: null },
    window: 9_950,
    injector: { silence: { t0: 1_000, t1: 1_001 }, clear: { t0: 8_000, t1: 8_001 }, drops: { input: 0, output: 0, forward: 0 } },
    resumed: null,
    leaves: [
      { leaf: "leaf1", away: null, back: null, changes: 0 },
      { leaf: "leaf2", away: null, back: null, changes: 0 },
    ],
    routes: [],
    sessions: { before: sessions, after: sessions },
  };
};

describe("a fault of the fabric tier", () => {
  it("takes each kind of the tier and the control, and names each other fault", () => {
    expect(FABRIC_TIER_FAULTS).toEqual(["stall", "blackhole", "route-flap"]);
    for (const each of SELF_TEST) expect(fabricFaultProblems(each.fault)).toEqual([]);
    expect(fabricFaultProblems({ kind: "partition" } as never)).toEqual([
      "the fabric tier does not apply the kind partition. It applies stall, blackhole, route-flap and the control none.",
    ]);
    expect(fabricFaultProblems({ kind: "stall", ms: 0 })).toEqual(["the ms of a stall is a positive number, not 0"]);
    expect(fabricFaultProblems({ kind: "none" } as never)).toEqual(["the ms of a none is a positive number, not undefined"]);
  });

  it("refuses a fault with problems before it reads the fabric", async () => {
    await expect(runFabricFault({} as FabricTierLab, { kind: "stall", ms: -1 })).rejects.toThrow(RangeError);
  });

  // The rig map of rigor names a fault of a routed fabric with the words of its dimensions: `stall`, `blackhole` and
  // `route-flap` on the layer `L3`. The rig `systems.fabric-tier` of `docs/rigs.json` thus names each kind of the tier.
  it("the rig systems.fabric-tier of docs/rigs.json names each kind of the tier, and nothing else", () => {
    const text = readFileSync(fileURLToPath(new URL("../../../docs/rigs.json", import.meta.url)), "utf8");
    const rigs = (JSON.parse(text) as { readonly rigs: readonly { readonly id: string; readonly runs?: readonly string[]; readonly gated: boolean; readonly cells: readonly Readonly<Record<string, readonly string[]>>[] }[] }).rigs;
    const rig = rigs.find((each) => each.id === "systems.fabric-tier");
    expect(rig?.gated).toBe(true);
    expect(rig?.runs).toEqual(["ci:fabric.yml"]);
    const cells = rig?.cells ?? [];
    const pairs = cells.flatMap((cell) => (cell["fault"] ?? []).flatMap((fault) => (cell["layer"] ?? []).map((layer) => `${fault}@${layer}`)));
    expect([...new Set(pairs)].sort()).toEqual(FABRIC_TIER_FAULTS.map((kind) => `${kind}@L3`).sort());
    expect([...new Set(cells.flatMap((cell) => cell["env"] ?? []))]).toEqual(["fabric"]);
  });
});

describe("the stream of a window", () => {
  const ms = 1e6;

  it("counts the datagrams in the window, the lost numbers and each interval over two intervals of the client", () => {
    const arrivals: FabricArrival[] = [
      { seq: 0, t: 900 * ms },
      { seq: 1, t: 1_000 * ms },
      { seq: 2, t: 1_050 * ms },
      { seq: 6, t: 1_300 * ms },
      { seq: 7, t: 1_350 * ms },
      { seq: 8, t: 2_100 * ms },
    ];
    expect(fabricStreamOf(arrivals, 1_000 * ms, 2_000 * ms)).toEqual({
      intervalMs: 50,
      received: 4,
      firstSeq: 1,
      lastSeq: 7,
      lost: 3,
      first: 0,
      last: 350,
      longest: 250,
      gaps: [{ at: 50, ms: 250, after: 2, before: 6 }],
    });
  });

  it("gives an empty stream for a window with no datagram", () => {
    expect(fabricStreamOf([], 0, 1_000 * ms)).toEqual({ intervalMs: 50, received: 0, firstSeq: null, lastSeq: null, lost: 0, first: null, last: null, longest: 0, gaps: [] });
  });

  it("reads each line of the target that tells a datagram, and no other line", () => {
    expect(arrivalOf('{"ev":"got","seq":4,"t":123456789}')).toEqual({ seq: 4, t: 123456789 });
    expect(arrivalOf('{"ev":"ready","port":9000}')).toBeNull();
    expect(arrivalOf('{"ev":"got","seq":1.5,"t":1}')).toBeNull();
    expect(arrivalOf("not json")).toBeNull();
  });
});

describe("the pins of a fabric record", () => {
  const record = { code: { commit: COMMIT, dirty: false }, image: { tag: TAG, build: BUILD }, frr: { image: FRR_IMAGE }, stream: { image: FABRIC_STREAM_IMAGE } };

  it("takes a record with a commit, a clean checkout, the harness with its build record and the images by digest", () => {
    expect(fabricRecordProblems(record)).toEqual([]);
  });

  it("refuses a record with no commit, a checkout with changes, a harness with no build record or an image with no digest", () => {
    expect(fabricRecordProblems({ ...record, code: undefined })).toEqual(["the record has no commit of the code that operated"]);
    expect(fabricRecordProblems({ ...record, code: { commit: COMMIT, dirty: true } })).toEqual([DIRTY]);
    expect(fabricRecordProblems({ ...record, image: { tag: TAG } })).toEqual([`the image of the harness: the image ${TAG} is a build with no build record`]);
    expect(fabricRecordProblems({ ...record, stream: { image: "node:24" } })).toEqual(["the image of the stream: the image node:24 has no digest"]);
  });
});

describe("the gate of the self-test", () => {
  // A fault that does nothing must fail the gate: the stall and the blackhole each have a result that only a real silence gives.
  it.each([1, 2, 3])("refuses a fault that does nothing for the case %i", (index) => {
    const each = SELF_TEST[index]!;
    expect(selfTestProblems(noOpRecord(each.fault), each)).not.toEqual([]);
  });

  it("takes a control that does nothing", () => {
    expect(selfTestProblems(noOpRecord(SELF_TEST[0]!.fault), SELF_TEST[0]!)).toEqual([]);
  });
});

describe("the scripts of the stream", () => {
  const folder = mkdtempSync(join(tmpdir(), "harness-fabric-"));
  const sink = join(folder, "sink.mjs");
  const stream = join(folder, "stream.mjs");
  writeFileSync(sink, FABRIC_SINK_SCRIPT);
  writeFileSync(stream, FABRIC_STREAM_SCRIPT);
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  // The containers run these scripts on Node.js with no build. A script that does not parse stops the lab at its start,
  // and only fabric.yml sees it. This check sees it in each run of the tests.
  it.each([sink, stream])("%s parses on Node.js", (file) => {
    expect(() => execFileSync(process.execPath, ["--check", file], { stdio: "pipe" })).not.toThrow();
  });

  it("sends numbered datagrams after the go file exists, and the target writes a line for each", async () => {
    const port = String(20_000 + Math.floor(Math.random() * 20_000));
    const go = join(folder, "go");
    const target = spawn(process.execPath, [sink, port], { stdio: ["ignore", "pipe", "inherit"] });
    const client = spawn(process.execPath, [stream, "127.0.0.1", port, "20", go], { stdio: "ignore" });
    try {
      const got: FabricArrival[] = [];
      await new Promise<void>((resolve, reject) => {
        const limit = setTimeout(() => reject(new Error(`the target wrote ${got.length} datagrams`)), 10_000);
        let rest = "";
        target.stdout.on("data", (chunk: Buffer) => {
          const lines = (rest + chunk.toString()).split("\n");
          rest = lines.pop() ?? "";
          for (const line of lines) {
            if (line.includes('"ready"')) writeFileSync(go, "");
            const arrival = arrivalOf(line);
            if (arrival !== null) got.push(arrival);
          }
          if (got.length >= 5) {
            clearTimeout(limit);
            resolve();
          }
        });
      });
      expect(got.slice(0, 5).map((each) => each.seq)).toEqual([0, 1, 2, 3, 4]);
    } finally {
      client.kill();
      target.kill();
    }
  }, 15_000);
});

const git = (args: readonly string[]): string =>
  execFileSync("git", [...args], { cwd: fileURLToPath(new URL(".", import.meta.url)), encoding: "utf8" }).trim();

describe.skipIf(!RUN)("the fabric tier on containerlab (HARNESS_FABRIC=1)", () => {
  let lab: FabricTierLab | undefined;
  beforeAll(async () => {
    const code = { commit: git(["rev-parse", "HEAD"]), dirty: git(["status", "--porcelain", "--untracked-files=no"]) !== "" };
    if (OUT !== undefined) mkdirSync(OUT, { recursive: true });
    lab = await openFabricLab({ code });
  }, 1_500_000);
  afterAll(async () => {
    await lab?.close();
  }, 120_000);

  for (const [index, each] of SELF_TEST.entries()) {
    it(each.name, async () => {
      const record = await runFabricFault(lab!, each.fault);
      if (OUT !== undefined) writeFileSync(join(OUT, `case-${index}.json`), `${JSON.stringify(record, null, 2)}\n`);
      expect(record.format).toBe(FABRIC_RECORD_FORMAT);
      expect(fabricRecordProblems(record)).toEqual([]);
      expect(selfTestProblems(record, each)).toEqual([]);
    }, 180_000);
  }
});

/** The cases of the LAN lab. Each fault changes the reach of the sample site, thus a fault that does nothing fails its case. */
const LAN_CASES: readonly (LanFault | LanControl)[] = [
  { kind: "none" },
  { kind: "partition", host: "alpha" },
  { kind: "node-loss", host: "alpha" },
  { kind: "node-loss", host: LAN_ROUTER },
];

// The LAN lab needs the same containerlab as the fabric tier, thus the one job of fabric.yml starts the two.
describe.skipIf(!RUN)("the LAN lab on containerlab (HARNESS_FABRIC=1)", () => {
  let lab: LanLab | undefined;
  beforeAll(async () => {
    const code = { commit: git(["rev-parse", "HEAD"]), dirty: git(["status", "--porcelain", "--untracked-files=no"]) !== "" };
    if (OUT !== undefined) mkdirSync(OUT, { recursive: true });
    lab = await openLanLab({ lan: SAMPLE_LAN, code });
  }, 1_500_000);
  afterAll(async () => {
    await lab?.close();
  }, 120_000);

  for (const [index, fault] of LAN_CASES.entries()) {
    it(`${fault.kind}${fault.kind === "none" ? "" : ` of ${fault.host}`}: the lab has the reach of the law, and the site comes back`, async () => {
      const record = await runLanFault(lab!, fault);
      if (OUT !== undefined) writeFileSync(join(OUT, `lan-${index}.json`), `${JSON.stringify(record, null, 2)}\n`);
      if (fault.kind !== "none") expect(record.measured).not.toEqual(lanReach(SAMPLE_LAN));
      expect(lanRecordProblems(record)).toEqual([]);
    }, 180_000);
  }
});
