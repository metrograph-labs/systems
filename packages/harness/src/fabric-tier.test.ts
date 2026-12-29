import { execFileSync, spawn, type ChildProcessByStdio } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { release, tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  FABRIC_RECORD_FORMAT,
  FABRIC_SINK_SCRIPT,
  FABRIC_STREAM_IMAGE,
  FABRIC_STREAM_SCRIPT,
  FABRIC_TIER_BFD_TIMERS,
  FABRIC_TIER_FAULTS,
  FABRIC_TIER_TIMERS,
  arrivalOf,
  detectorOrderProblems,
  fabricFaultProblems,
  fabricRecordProblems,
  fabricStreamOf,
  openFabricLab,
  runFabricFault,
  tcpErrorOf,
  tcpRecoveryLimit,
  type FabricArrival,
  type FabricControl,
  type FabricFault,
  type FabricRecord,
  type FabricTierLab,
} from "./fabric-tier.ts";
import { FRR_IMAGE } from "./fabric.ts";
import { DIAGNOSIS_SERVICES, networkAskArgv, networkCaseProblems, openNetworkLab, runNetworkCase, type NetworkAnswer, type NetworkLab } from "./network-lab.ts";
import { DIAGNOSIS_NETWORK, addressOf, endAt, networkOfTopology, withHost, type LinkFault, type NetworkControl } from "./network.ts";
import { LAN_ROUTER, SAMPLE_LAN, lanReach, lanRecordProblems, openLanLab, runLanFault, type LanControl, type LanFault, type LanLab } from "./lan.ts";
import { FLOWS, openPathLab, pathRecordProblems, pathShareOf, runPathFault, type PathLab, type PathRecord } from "./path-tier.ts";
import { mergeRecordProblems, openMergeLab, type MergeLab } from "./merge-lab.ts";
import { openSitesLab, type SitesLab } from "./sites-lab.ts";
import { STORE_STREAMS, sitesRecordProblems, streamTimes, type SitesFault } from "./sites.ts";
import type { BuildRecord } from "./image.ts";
import { DIRTY } from "./pins.ts";
import type { Fabric } from "./cell.ts";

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

/**
 * The self-test of the tier with BFD, as data. The BGP timers stay, and BFD operates at 240 ms times 3.
 *
 * - The control permits no gap over 200 ms. A false detection of BFD on a hosted runner changes a route, thus it fails here.
 * - A blackhole moves each leaf when BFD detects. The last BFD packet came 0 ms to 240 ms before the silence, thus the
 *   detection comes 480 ms to 720 ms after it. The install of the route adds less than 80 ms.
 * - BFD has no stall case. The injector takes some 100 ms for each command, thus it cannot make a silence that is
 *   surely under 480 ms and longer than the noise of the stream.
 */
const BFD_SELF_TEST: readonly SelfTest[] = [
  {
    name: "the control with BFD: no gap over 200 ms, and no route change",
    fault: { kind: "none", ms: 5_000 },
    longestMax: 200,
    routes: "none",
    sessions: "same",
  },
  {
    name: "a blackhole with BFD: each leaf moves in 0.48 s to 0.80 s, and the stream goes on through spine2 before the clear",
    fault: { kind: "blackhole" },
    routes: "move",
    away: [480, 800],
    drops: true,
    resumed: true,
    sessions: "spine1-down",
  },
  {
    name: "a route flap with BFD: each leaf moves in 0.48 s to 0.80 s and comes back to spine1, and the stream goes on",
    fault: { kind: "route-flap" },
    routes: "flap",
    away: [480, 800],
    drops: true,
    resumed: true,
    afterClearMax: 300,
    sessions: "back",
  },
];

/** The index of the blackhole in each self-test. The order of the timers compares these two records. */
const BLACKHOLE = { bgp: 2, bfd: 1 } as const;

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
    tcp: { echoes: 200, recovered: null, error: null },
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
    expect(arrivalOf('{"ev":"echo","seq":4,"t":123456789}')).toBeNull();
  });

  it("reads each line that came back on TCP, and each error of the connection", () => {
    expect(arrivalOf('{"ev":"echo","seq":4,"t":123456789}', "echo")).toEqual({ seq: 4, t: 123456789 });
    expect(arrivalOf('{"ev":"got","seq":4,"t":123456789}', "echo")).toBeNull();
    expect(tcpErrorOf('{"ev":"tcp-error","errno":"ETIMEDOUT","t":5}')).toEqual({ errno: "ETIMEDOUT", t: 5 });
    expect(tcpErrorOf('{"ev":"echo","seq":4,"t":5}')).toBeNull();
    expect(tcpErrorOf("not json")).toBeNull();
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
  it.each([...SELF_TEST.slice(1), ...BFD_SELF_TEST.slice(1)])("refuses a fault that does nothing for the case $name", (each) => {
    expect(selfTestProblems(noOpRecord(each.fault), each)).not.toEqual([]);
  });

  it("the order of the timers compares the blackhole of each self-test", () => {
    expect(SELF_TEST[BLACKHOLE.bgp]?.fault).toEqual({ kind: "blackhole" });
    expect(BFD_SELF_TEST[BLACKHOLE.bfd]?.fault).toEqual({ kind: "blackhole" });
  });

  it("takes a control that does nothing", () => {
    expect(selfTestProblems(noOpRecord(SELF_TEST[0]!.fault), SELF_TEST[0]!)).toEqual([]);
  });
});

describe("the order of BFD, TCP and the BGP hold timer", () => {
  const blackhole = (bfd: FabricRecord["timers"]["bfd"], away: readonly [number, number], recovered: number | null): FabricRecord => ({
    ...noOpRecord({ kind: "blackhole" }),
    timers: { keepaliveS: 2, holdS: 6, bfd },
    leaves: [
      { leaf: "leaf1", away: away[0], back: null, changes: 1 },
      { leaf: "leaf2", away: away[1], back: null, changes: 1 },
    ],
    tcp: { echoes: 100, recovered, error: null },
  });
  const BFD = { intervalMs: 240, multiplier: 3 };
  const bgp = blackhole(null, [4_600, 5_200], 6_400);
  const bfd = blackhole(BFD, [560, 700], 820);

  it("holds when BFD moves first, and TCP recovers at its next firing after each move", () => {
    expect(detectorOrderProblems(bgp, bfd)).toEqual([]);
  });

  it("refuses a fault that did nothing, and two records with the same detector", () => {
    const nothing = noOpRecord({ kind: "blackhole" });
    expect(detectorOrderProblems(nothing, nothing)).toEqual(["the second record has no BFD", "BGP: a leaf did not move", "BFD: a leaf did not move"]);
    expect(detectorOrderProblems(bfd, bfd)[0]).toBe("the first record has BFD");
  });

  it("refuses a BFD that did not detect: the hold timer moved the leaves", () => {
    expect(detectorOrderProblems(bgp, blackhole(BFD, [4_700, 5_100], 6_400))).toEqual([
      "BFD moved the later leaf after 5100 ms, not before the first move of the hold timer at 4600 ms",
      "with BFD, TCP recovered after 6400 ms, not before the first move of the hold timer at 4600 ms",
    ]);
  });

  it("refuses a TCP connection that failed, that did not recover, or that recovered after its next firing", () => {
    expect(detectorOrderProblems({ ...bgp, tcp: { echoes: 3, recovered: null, error: "ETIMEDOUT" } }, bfd)).toEqual([
      "BGP: the TCP connection failed with ETIMEDOUT",
      "BGP: TCP did not recover after the move",
    ]);
    expect(detectorOrderProblems(bgp, blackhole(BFD, [560, 700], 3_300))).toEqual(["BFD: TCP recovered 3300 ms after the silence, not 700 ms to 1975 ms"]);
  });

  // The firings of the doubling timer, each at most one eighth late: the first one after a move is always in the limit.
  it("holds the first firing of the doubling timer after each move", () => {
    for (const first of [200, 225, 250, 300]) {
      for (let moved = 480; moved <= 6_100; moved += 7) {
        let [at, wait] = [first, 200];
        while (at < moved) {
          wait *= 2;
          at += wait * 1.125;
        }
        expect(at).toBeLessThanOrEqual(tcpRecoveryLimit(moved));
      }
    }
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

  /**
   * This function starts the target on a free port, and it returns when the target is ready. A connection of another test can
   * have the port, and then the target ends. Thus the function takes a second port. The ports are below those that Linux
   * gives to a connection.
   */
  const openTarget = async (first?: number): Promise<{ target: ChildProcessByStdio<null, Readable, null>; port: string }> => {
    for (let left = 5; ; left -= 1) {
      const port = String(left === 5 && first !== undefined ? first : 20_000 + Math.floor(Math.random() * 12_000));
      const target = spawn(process.execPath, [sink, port], { stdio: ["ignore", "pipe", "ignore"] });
      const ready = await new Promise<boolean>((resolve) => {
        target.stdout.once("data", () => resolve(true));
        target.once("exit", () => resolve(false));
      });
      if (ready) return { target, port };
      if (left === 1) throw new Error(`the target did not start on five ports, the last one is ${port}`);
    }
  };

  it("starts the target on a second port when the first one is taken", async () => {
    const holder = createServer();
    await new Promise<void>((resolve) => holder.listen(0, "0.0.0.0", resolve));
    const taken = (holder.address() as AddressInfo).port;
    const { target, port } = await openTarget(taken);
    target.kill();
    holder.close();
    expect(port).not.toBe(String(taken));
  });

  it("sends numbered datagrams after the go file exists, and the target writes a line for each", async () => {
    const go = join(folder, "go");
    const { target, port } = await openTarget();
    const client = spawn(process.execPath, [stream, "127.0.0.1", port, "20", go], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    client.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    const echoes = (): number[] => out.split("\n").flatMap((line) => arrivalOf(line, "echo")?.seq ?? []);
    try {
      const got: FabricArrival[] = [];
      await new Promise<void>((resolve, reject) => {
        const limit = setTimeout(() => reject(new Error(`the target wrote ${got.length} datagrams`)), 10_000);
        let rest = "";
        target.stdout.on("data", (chunk: Buffer) => {
          const lines = (rest + chunk.toString()).split("\n");
          rest = lines.pop() ?? "";
          for (const line of lines) {
            const arrival = arrivalOf(line);
            if (arrival !== null) got.push(arrival);
          }
          if (got.length >= 5 && echoes().length >= 5) {
            clearTimeout(limit);
            resolve();
          }
        });
        writeFileSync(go, "");
      });
      expect(got.slice(0, 5).map((each) => each.seq)).toEqual([0, 1, 2, 3, 4]);
      expect(echoes().slice(0, 5)).toEqual([0, 1, 2, 3, 4]);
    } finally {
      client.kill();
      target.kill();
    }
  }, 15_000);
});

const git = (args: readonly string[]): string =>
  execFileSync("git", [...args], { cwd: fileURLToPath(new URL(".", import.meta.url)), encoding: "utf8" }).trim();

describe.skipIf(!RUN)("the fabric tier on containerlab (HARNESS_FABRIC=1)", () => {
  const blackholes: { bgp?: FabricRecord; bfd?: FabricRecord } = {};

  /** This function operates one self-test on a lab with the timers of its routers. The files of its records start with `prefix`. */
  const operate = (arm: "bgp" | "bfd", timers: Fabric, prefix: string, cases: readonly SelfTest[]): void => {
    describe(arm === "bgp" ? "with the hold timer alone" : "with BFD", () => {
      let lab: FabricTierLab | undefined;
      beforeAll(async () => {
        const code = { commit: git(["rev-parse", "HEAD"]), dirty: git(["status", "--porcelain", "--untracked-files=no"]) !== "" };
        if (OUT !== undefined) mkdirSync(OUT, { recursive: true });
        lab = await openFabricLab({ code, timers });
      }, 1_500_000);
      afterAll(async () => {
        await lab?.close();
      }, 120_000);

      for (const [index, each] of cases.entries()) {
        it(each.name, async () => {
          const record = await runFabricFault(lab!, each.fault);
          if (OUT !== undefined) writeFileSync(join(OUT, `${prefix}${index}.json`), `${JSON.stringify(record, null, 2)}\n`);
          if (index === BLACKHOLE[arm]) blackholes[arm] = record;
          // the log of the job keeps the measured values of each case
          console.log(`${each.name}: moves ${record.leaves.map((leaf) => String(leaf.away)).join(" and ")} ms, TCP recovered ${String(record.tcp.recovered)} ms, longest gap ${record.stream.longest} ms`);
          expect(record.format).toBe(FABRIC_RECORD_FORMAT);
          expect(fabricRecordProblems(record)).toEqual([]);
          expect(record.tcp.error).toBeNull();
          expect(selfTestProblems(record, each)).toEqual([]);
        }, 180_000);
      }
    });
  };

  operate("bgp", FABRIC_TIER_TIMERS, "case-", SELF_TEST);
  operate("bfd", FABRIC_TIER_BFD_TIMERS, "bfd-case-", BFD_SELF_TEST);

  it("BFD moves the leaves before the hold timer, and TCP recovers at its next firing after each move", () => {
    expect(blackholes.bgp, "the blackhole with the hold timer alone gave no record").toBeDefined();
    expect(blackholes.bfd, "the blackhole with BFD gave no record").toBeDefined();
    expect(detectorOrderProblems(blackholes.bgp!, blackholes.bfd!)).toEqual([]);
  });
});

/**
 * The cases of the path tier. The control comes first: a flow that stops with no fault makes each later case false. The two
 * kinds of seeds give two shares of the flows, thus a prediction that ignores the reply fails the last case.
 */
const PATH_CASES: ReadonlyArray<Pick<PathRecord, "fault"> & { readonly seeds: "one" | "own"; readonly name: string }> = [
  { name: "the control: no flow stops, and each new connection succeeds", fault: "none", seeds: "own" },
  { name: "one seed in the two leaves: the order of their paths gives the share", fault: "path", seeds: "one" },
  { name: "a seed for each leaf: three quarters of the flows stop", fault: "path", seeds: "own" },
];

// The path tier needs the same containerlab as the fabric tier, thus the one job of fabric.yml starts the two.
describe.skipIf(!RUN)("the path tier on containerlab (HARNESS_FABRIC=1)", () => {
  let lab: PathLab | undefined;
  beforeAll(async () => {
    const code = { commit: git(["rev-parse", "HEAD"]), dirty: git(["status", "--porcelain", "--untracked-files=no"]) !== "" };
    if (OUT !== undefined) mkdirSync(OUT, { recursive: true });
    lab = await openPathLab({ code });
  }, 1_500_000);
  afterAll(async () => {
    await lab?.close();
  }, 120_000);

  for (const [index, { name, ...options }] of PATH_CASES.entries()) {
    it(name, async (context) => {
      const record = await runPathFault(lab!, options);
      if (OUT !== undefined) writeFileSync(join(OUT, `path-${index}.json`), `${JSON.stringify(record, null, 2)}\n`);
      const share = pathShareOf(record);
      console.log(`${name}: ${share.predicted} of ${share.flows} flows are on the failed path, ${share.stopped} stopped, ${share.escaped} of ${FLOWS} new connections succeeded, seeds ${String(record.seeds)}, order ${record.order.leaf1.join(" ")} and ${record.order.leaf2.join(" ")}`);
      expect(pathRecordProblems(record)).toEqual([]);
      expect(share.stopped).toBe(share.predicted);
      if (record.seeds === null) context.skip("the kernel has no sysctl for the seed of the hash, thus the two leaves have one seed");
    }, 180_000);
  }
});

/** The cases of the three sites. The control comes first: a wrong delay or a slow disk there makes each later case false. */
const SITES_CASES: ReadonlyArray<{ readonly name: string; readonly fault: SitesFault }> = [
  { name: "the control: each write takes the round trip of its replies", fault: "none" },
  { name: "a route moves: no write waits, and the round trips change", fault: "move" },
  { name: "a route fails: only a write that needs the far reply waits", fault: "fail" },
];

// The three sites need the same containerlab as the fabric tier, thus the one job of fabric.yml starts the two.
describe.skipIf(!RUN)("the stores of three sites on containerlab (HARNESS_FABRIC=1)", () => {
  let lab: SitesLab | undefined;
  beforeAll(async () => {
    const code = { commit: git(["rev-parse", "HEAD"]), dirty: git(["status", "--porcelain", "--untracked-files=no"]) !== "" };
    if (OUT !== undefined) mkdirSync(OUT, { recursive: true });
    lab = await openSitesLab({ code });
  }, 1_500_000);
  afterAll(async () => {
    await lab?.close();
  }, 120_000);

  for (const { name, fault } of SITES_CASES) {
    it(name, async () => {
      const record = await lab!.run(fault);
      if (OUT !== undefined) writeFileSync(join(OUT, `sites-${fault}.json`), `${JSON.stringify(record, null, 2)}\n`);
      for (const stream of STORE_STREAMS) {
        const { before, longest, after } = streamTimes(record, record.streams[stream]);
        console.log(`${fault}, ${stream}: a write takes ${before} ms before and ${after} ms after, and the longest one took ${longest} ms`);
      }
      console.log(`${fault}: the routes moved at ${record.moved.a} ms and ${record.moved.b} ms, and the host uses ${record.memory.used} MB`);
      expect(sitesRecordProblems(record)).toEqual([]);
    }, 300_000);
  }
});

/**
 * The sizes of the two branches of the control, in edits. The update of the first one fits in one flight of TCP, and the two others
 * need 3 and 6 more round trips. The first one leaves place for the packet of the version, which is in the same flight. The law comes before each run, and the control has almost no work of its own.
 */
const MERGE_CASES = [500, 10_000, 100_000] as const;

// The two peers need the network of the three sites, thus the one job of fabric.yml starts this lab too.
describe.skipIf(!RUN)("a merge after a partition between two sites (HARNESS_FABRIC=1)", () => {
  let lab: MergeLab | undefined;
  beforeAll(async () => {
    const code = { commit: git(["rev-parse", "HEAD"]), dirty: git(["status", "--porcelain", "--untracked-files=no"]) !== "" };
    if (OUT !== undefined) mkdirSync(OUT, { recursive: true });
    lab = await openMergeLab({ code });
  }, 1_500_000);
  afterAll(async () => {
    await lab?.close();
  }, 120_000);

  for (const edits of MERGE_CASES) {
    it(`the control with ${edits} edits in each branch: the merge ends in the time of the transport`, async () => {
      const record = await lab!.run(edits);
      if (OUT !== undefined) writeFileSync(join(OUT, `merge-${edits}.json`), `${JSON.stringify(record, null, 2)}\n`);
      for (const [site, { open, merged, sent, work }] of Object.entries(record.reading.peers)) {
        console.log(`${edits} edits, ${site}: ${sent} bytes sent, open at ${open.toFixed(1)} ms, equal at ${merged.toFixed(1)} ms, the merge took ${work.toFixed(1)} ms`);
      }
      expect(mergeRecordProblems(record)).toEqual([]);
    }, 240_000);
  }
});

/** The cases of the LAN lab. Each fault changes the reach of the sample site, thus a fault that does nothing fails its case. */
const LAN_CASES: readonly (LanFault | LanControl)[] = [
  { kind: "none" },
  { kind: "partition", host: "alpha" },
  { kind: "host-cut", host: "alpha" },
  { kind: "host-cut", host: LAN_ROUTER },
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

/** The cases of a network of a diagnosis: each fault, and whether the target and the reference answer the client. */
const DIAGNOSIS_CASES: readonly { readonly fault: LinkFault | NetworkControl; readonly target: boolean; readonly reference: boolean; readonly least?: number }[] = [
  { fault: { kind: "none" }, target: true, reference: true },
  { fault: { kind: "blackhole", link: "to-target", at: "r3" }, target: false, reference: true },
  { fault: { kind: "rst", link: "to-target", at: "r3" }, target: false, reference: true },
  { fault: { kind: "reject", link: "to-target", at: "r3" }, target: false, reference: true },
  { fault: { kind: "link-down", link: "transit", at: "r2" }, target: false, reference: false },
  { fault: { kind: "mtu", bytes: 1300, link: "transit", at: "r3" }, target: true, reference: true },
  { fault: { kind: "loss", percent: 10, link: "transit", at: "r3" }, target: true, reference: true },
  { fault: { kind: "delay", ms: 200, jitterMs: 20, link: "transit", at: "r3" }, target: true, reference: true, least: 360 },
];

describe.skipIf(!RUN)("the network lab on containerlab (HARNESS_FABRIC=1)", () => {
  const code = RUN ? { commit: git(["rev-parse", "HEAD"]), dirty: git(["status", "--porcelain", "--untracked-files=no"]) !== "" } : { commit: "", dirty: false };
  let lab: NetworkLab | undefined;
  afterEach(async (context) => {
    // the lab stays open for the next case of the same network, and the last case of a network closes it
    if (context.task.name.endsWith("(last)")) {
      await lab?.close();
      lab = undefined;
    }
  }, 120_000);
  afterAll(async () => {
    await lab?.close();
  }, 120_000);
  const write = (name: string, record: unknown): void => {
    if (OUT === undefined) return;
    mkdirSync(OUT, { recursive: true });
    writeFileSync(join(OUT, `${name}.json`), `${JSON.stringify(record, null, 2)}\n`);
  };

  for (const [index, { fault, target, reference, least = 0 }] of DIAGNOSIS_CASES.entries()) {
    const last = index === DIAGNOSIS_CASES.length - 1 ? " (last)" : "";
    it(`${fault.kind}${fault.kind === "none" ? "" : ` of ${fault.link} at ${fault.at}`}: a client gets the answers of the law${last}`, async () => {
      lab ??= await openNetworkLab({ network: DIAGNOSIS_NETWORK, services: DIAGNOSIS_SERVICES, code });
      const record = await runNetworkCase(lab, { fault, command: { node: "client", argv: networkAskArgv(0, "https://target.test/bytes/200000", "https://reference.test/bytes/200000") } });
      write(`network-${index}`, record);
      expect(networkCaseProblems(record)).toEqual([]);
      const answers = JSON.parse(record.command.stdout) as NetworkAnswer[];
      console.log(`${fault.kind}: ${record.command.stdout.trim()}, the network was whole again after ${record.restoredMs} ms`);
      expect(answers.map((answer) => answer.ok)).toEqual([target, reference]);
      if (least > 0) for (const answer of answers) expect(answer.ms).toBeGreaterThan(least);
    }, 600_000);
  }

  it("a fabric with a sibling behind a leaf: the client reaches the target again through the other spine (last)", async () => {
    const network = withHost(networkOfTopology({ name: "fabric", hops: [], fabric: FABRIC_TIER_TIMERS }), "leaf2", { name: "reference", kind: "host" }, "10.3.0.0/24");
    const address = (name: string): string => addressOf(endAt(network.links.find((link) => endAt(link, name) !== undefined)!, name)!);
    lab = await openNetworkLab({ network, services: { target: "https", reference: "https" }, code });
    const fault: LinkFault = { kind: "blackhole", link: "leaf1-spine1", at: "leaf1" };
    // Only spine1 stops to hear its neighbor, and its last messages to leaf1 wait for an acknowledgement that does not come.
    // Thus leaf1 moves after its own hold timer: up to one keepalive after the hold time. A new connection has 10 s in
    // the client, and its next SYN after the move can be later. Thus the client asks again.
    const record = await runNetworkCase(lab, { fault, command: { node: "client", argv: networkAskArgv(30_000, `https://${address("target")}/`, `https://${address("reference")}/`) } });
    write("network-fabric", record);
    console.log(`fabric: ${record.command.stdout.trim()}`);
    expect(networkCaseProblems(record)).toEqual([]);
    for (const answer of JSON.parse(record.command.stdout) as NetworkAnswer[]) {
      expect(answer.ok).toBe(true);
      // the routes move no earlier than the hold time less one keepalive
      expect(answer.ms).toBeGreaterThan(4_000);
    }
  }, 600_000);
});

/** The root of the repository. The cells are in a package that needs this one, thus the block starts them as a process. */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
/** The limit in ms for the six cells of the fabric. Without a limit, a cell that stops takes the records of the whole job with it. */
const CELLS_MS = 960_000;

/** The limit in ms for the read of the records. */
const READ_MS = 60_000;

/**
 * This function starts a program at the root, sends its output to the log, and gives its exit code. Null is a program that
 * the limit stopped. The program has a process group of its own, thus the limit also stops the processes that it started.
 */
const started = (args: readonly string[], env: Readonly<Record<string, string>>, limit: number): Promise<number | null> =>
  new Promise((resolve, reject) => {
    // a run of Vitest must not get the variables of the run that starts it
    const own = Object.entries(process.env).filter(([name]) => !name.startsWith("VITEST"));
    const child = spawn("pnpm", [...args], { cwd: ROOT, env: { ...Object.fromEntries(own), ...env }, stdio: ["ignore", "inherit", "inherit"], detached: true });
    const stop = setTimeout(() => process.kill(-child.pid!, "SIGKILL"), limit);
    child.once("error", (error) => {
      clearTimeout(stop);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(stop);
      resolve(code);
    });
  });

// The cells use the client and the Redis server of the direct pair, on the same four routers. They need the containerlab of
// the fabric tier too, thus the one job of fabric.yml starts them.
describe.skipIf(!RUN)("the three clocks of a dead path, between a client and Redis (HARNESS_FABRIC=1)", () => {
  it("BFD comes first, then the hold timer, and TCP does not give up: the records of the cells obey the prediction", async () => {
    const folder = OUT === undefined ? mkdtempSync(join(tmpdir(), "fabric-cells-")) : join(OUT, "cells");
    const hz = /^CONFIG_HZ=(\d+)$/m.exec(readFileSync(`/boot/config-${release()}`, "utf8"))?.[1];
    expect(hz, "the config of the kernel gives no CONFIG_HZ").toBeDefined();
    const env = { CELLS: "1", CELLS_ONLY: "^E3[.]", CELLS_OUT: folder, CELLS_HZ: hz! };
    // the code of the runner tells only that each cell wrote its record. The read of the records is the gate
    expect(await started(["--filter", "@systems/cells", "exec", "vitest", "run", "src/run.test.ts"], env, CELLS_MS), "a cell gave no record").toBe(0);
    expect(await started(["exec", "tsx", "packages/cells/src/fabric-cli.ts", folder], env, READ_MS), "the records do not obey the prediction").toBe(0);
  }, CELLS_MS + 2 * READ_MS);
});
