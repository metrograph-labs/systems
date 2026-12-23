import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FABRIC_SINK_SCRIPT, FABRIC_STREAM_IMAGE } from "./fabric-tier.ts";
import { FRR_IMAGE, ROUTERS, forwardDrops, frrConf, leafLacks, topologyOf } from "./fabric.ts";
import {
  FLOWS,
  PATHS,
  PATH_FLOWS_SCRIPT,
  PATH_RECORD_FORMAT,
  PATH_SEEDS,
  PATH_TIER_FABRIC,
  hitBy,
  hitShare,
  orderOf,
  samePlace,
  pathFlowsOf,
  pathRecordProblems,
  pathRedialsOf,
  pathShareOf,
  routeQueries,
  spinesOf,
  type FlowPath,
  type FlowsReading,
  type PathRecord,
} from "./path-tier.ts";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const TAG = "loom-harness:0123456789ab";

/** This record holds the law: `hits` of the flows are on the failed path, and each one stops for the time of the fault. */
const holds = (hits: number, seeds: PathRecord["seeds"] = "one"): PathRecord => {
  const pathOf = (port: number, index: number): FlowPath => ({ port, request: index < hits ? "spine1" : "spine2", reply: index < hits ? "spine1" : "spine2" });
  const indexes = Array.from({ length: FLOWS }, (_, index) => index);
  const sessions = { leaf1: { up: 2, established: 2 }, leaf2: { up: 2, established: 2 } };
  return {
    format: PATH_RECORD_FORMAT,
    fault: "path",
    at: "2026-12-22T00:00:00.000Z",
    code: { commit: COMMIT, dirty: false },
    substrate: {} as PathRecord["substrate"],
    image: { tag: TAG, build: { tag: TAG, bases: [`alpine:3.23@sha256:${"a".repeat(64)}`], locks: {}, versions: {} } },
    frr: { image: FRR_IMAGE },
    stream: { image: FABRIC_STREAM_IMAGE },
    containerlab: "0.82.0",
    seeds,
    order: { leaf1: ["spine1", "spine2"], leaf2: ["spine1", "spine2"] },
    failed: { t0: 1_800, t1: 1_950 },
    healed: { t0: 8_000, t1: 8_150 },
    drops: 900,
    flows: indexes.map((index) => ({
      ...pathOf(20_000 + index, index),
      echoes: 170,
      ...(index < hits ? { longestMs: 12_700, from: 1_900, to: 14_600 } : { longestMs: 104, from: 300, to: 404 }),
      error: null,
    })),
    redials: indexes.map((index) => ({ ...pathOf(20_500 + index, index), start: 3_010, connectedMs: index < hits ? null : 1.2 })),
    routeChanges: 0,
    sessions: { before: sessions, after: sessions },
  };
};

describe("a fabric with two paths at the same cost", () => {
  const leaf = ROUTERS[0]!;

  it("has no weight, two paths and one set over the two AS numbers of the spines", () => {
    const conf = frrConf(leaf, PATH_TIER_FABRIC);
    expect(conf).toContain("  maximum-paths 2\n");
    expect(conf).toContain(" bgp bestpath as-path multipath-relax\n");
    expect(conf).not.toContain(" weight ");
    const single = frrConf(leaf, { ...PATH_TIER_FABRIC, equalCost: false });
    expect(single).toContain("  maximum-paths 1\n");
    expect(single).toContain("  neighbor 10.0.1.1 weight 100\n");
    expect(single).not.toContain("multipath-relax");
  });

  it("hashes the header of each packet, and only in a fabric with equal costs", () => {
    const topology = topologyOf("e3-x", "/tmp/x", "client", "target", PATH_TIER_FABRIC);
    expect(topology.match(/fib_multipath_hash_policy: 3/g)).toHaveLength(ROUTERS.length);
    expect(topology.match(/fib_multipath_hash_fields: 55/g)).toHaveLength(ROUTERS.length);
    // the bits of the source, the destination, the protocol and the two ports
    expect(0x01 | 0x02 | 0x04 | 0x10 | 0x20).toBe(55);
    expect(topologyOf("e3-x", "/tmp/x", "client", "target")).not.toContain("multipath");
  });

  it("is ready only when each leaf holds the two spines", () => {
    const up = { bgpState: "Established", connectionsEstablished: 1 };
    const views = { neighbors: JSON.stringify({ a: up, b: up }), paths: JSON.stringify({ paths: [{}, {}] }), bfd: null, equalCost: true };
    const [one, two] = ["nexthop via 10.0.1.1 dev eth1 weight 1 ", "nexthop via 10.0.2.1 dev eth2 weight 1 "];
    expect(leafLacks({ ...views, route: `10.2.0.0/24 nhid 9 proto bgp metric 20 \\ ${one}\\ ${two}` })).toBeNull();
    expect(leafLacks({ ...views, route: `10.2.0.0/24 ${one}` })).toContain("spine2");
    expect(leafLacks({ ...views, route: `10.2.0.0/24 ${two}` })).toContain("spine1");
    expect(leafLacks({ ...views, route: "" })).toContain("no route");
  });

  it("reads the drops of the failed path, and null when the path is not failed", () => {
    expect(forwardDrops("*filter\n:FORWARD ACCEPT [9:9]\n[41:2460] -A FORWARD -j DROP\nCOMMIT\n")).toBe(41);
    expect(forwardDrops("*filter\n:FORWARD ACCEPT [9:9]\nCOMMIT\n")).toBeNull();
    expect(forwardDrops("[41:2460] -A FORWARD -s 10.0.0.1/32 -j DROP\n")).toBeNull();
  });
});

describe("the path of a flow", () => {
  it("asks the kernel of a leaf for the five numbers of the request and of the reply", () => {
    expect(routeQueries("request", [20_000, 20_001]).split("\n")).toEqual([
      "route get 10.2.0.2 from 10.1.0.2 iif eth3 ipproto tcp sport 20000 dport 9000",
      "route get 10.2.0.2 from 10.1.0.2 iif eth3 ipproto tcp sport 20001 dport 9000",
    ]);
    expect(routeQueries("reply", [20_000])).toBe("route get 10.1.0.2 from 10.2.0.2 iif eth3 ipproto tcp sport 9000 dport 20000");
  });

  it("reads the spine of each answer", () => {
    const line = (via: string, dev: string) => `10.2.0.2 from 10.1.0.2 via ${via} dev ${dev} \\    cache iif eth3 `;
    expect(spinesOf(`${line("10.0.1.1", "eth1")}\n${line("10.0.2.1", "eth2")}\n`)).toEqual(["spine1", "spine2"]);
    expect(() => spinesOf("unreachable 10.2.0.2")).toThrow("no spine");
  });

  it("is hit when one of its two directions goes through the failed spine", () => {
    const path = (request: FlowPath["request"], reply: FlowPath["reply"]) => hitBy({ port: 1, request, reply }, "spine1");
    expect([path("spine1", "spine1"), path("spine1", "spine2"), path("spine2", "spine1"), path("spine2", "spine2")]).toEqual([true, true, true, false]);
  });
});

describe("the share of the flows that a failed path stops", () => {
  it("is 1/2 or 1 with one seed, and 3/4 with a seed for each leaf", () => {
    expect(hitShare(PATHS, "one", true)).toBe(0.5);
    expect(hitShare(PATHS, "one", false)).toBe(1);
    expect(hitShare(PATHS, "own", true)).toBe(0.75);
    expect(hitShare(PATHS, "own", false)).toBe(0.75);
  });

  it("reads the order of the paths of a leaf from its kernel", () => {
    const [one, two] = ["nexthop via 10.0.3.1 dev eth1 weight 1 ", "nexthop via 10.0.4.1 dev eth2 weight 1"];
    expect(orderOf(`10.1.0.0/24 nhid 9 proto bgp metric 20 \\ ${two} \\ ${one}`)).toEqual(["spine2", "spine1"]);
    expect(orderOf(`10.1.0.0/24 proto bgp \\ ${one}\\ ${two}`)).toEqual(["spine1", "spine2"]);
    expect(samePlace({ leaf1: ["spine1", "spine2"], leaf2: ["spine2", "spine1"] }, "spine1")).toBe(false);
  });

  // With one seed, the place of the request is the place of the reply. The failed path is the first one of leaf1.
  it("is the count of the places that touch the failed path with one seed, for each place in the other leaf", () => {
    for (let paths = 2; paths <= 16; paths += 1) {
      for (let place = 0; place < paths; place += 1) {
        const hits = Array.from({ length: paths }, (_, pick) => pick).filter((pick) => pick === 0 || pick === place).length;
        expect(hitShare(paths, "one", place === 0)).toBeCloseTo(hits / paths, 12);
      }
    }
  });

  // The count over each pair of picks: a leaf picks one of n paths for the request, and the other picks for the reply.
  it("is the count of the pairs of picks that touch the failed path, for each count of paths", () => {
    for (let paths = 1; paths <= 16; paths += 1) {
      let hits = 0;
      for (let request = 0; request < paths; request += 1) for (let reply = 0; reply < paths; reply += 1) if (request === 0 || reply === 0) hits += 1;
      expect(hitShare(paths, "own", true)).toBeCloseTo(hits / paths ** 2, 12);
      expect(hitShare(paths, "own", true)).toBeGreaterThanOrEqual(hitShare(paths, "one", true));
    }
  });

  it("has a seed for each kind: equal in one, and different in own", () => {
    expect(PATH_SEEDS.one.leaf1).toBe(PATH_SEEDS.one.leaf2);
    expect(PATH_SEEDS.own.leaf1).not.toBe(PATH_SEEDS.own.leaf2);
  });
});

describe("the record of a failed path", () => {
  it("has no problem when the flows on the failed path stop and the others stay healthy", () => {
    expect(pathRecordProblems(holds(64))).toEqual([]);
    expect(pathShareOf(holds(64))).toEqual({ flows: FLOWS, predicted: 64, stopped: 64, escaped: 64 });
    expect(pathRecordProblems(holds(96, "own"))).toEqual([]);
  });

  it("refuses a share that is not the share of the hash", () => {
    expect(pathRecordProblems(holds(96, "one"))).toEqual([expect.stringMatching(/^96 of 128 flows are on the failed path, not \d+ to \d+$/)]);
    expect(pathRecordProblems(holds(64, "own"))).toEqual([expect.stringContaining("64 of 128 flows")]);
    expect(pathRecordProblems(holds(64, null))).toEqual([]);
  });

  // the first read of the lab: the lists of the two leaves have two orders, and one failed path stops each flow
  it("takes a stop of each flow with one seed when the two leaves have two orders, and refuses a half", () => {
    const order = { leaf1: ["spine1", "spine2"], leaf2: ["spine2", "spine1"] } as const;
    const crossed = <T extends FlowPath>(path: T, index: number): T => ({ ...path, request: index % 2 === 0 ? "spine1" : "spine2", reply: index % 2 === 0 ? "spine2" : "spine1" });
    const all = holds(FLOWS);
    expect(pathRecordProblems({ ...all, order, flows: all.flows.map(crossed), redials: all.redials.map(crossed) })).toEqual([]);
    expect(pathRecordProblems({ ...holds(64), order })).toEqual([
      "128 flows have two places in the lists of the leaves, and one seed gives one place",
      "64 of 128 flows are on the failed path, not 128 to 128",
    ]);
    expect(pathRecordProblems({ ...holds(64), order: { ...order, leaf2: ["spine1"] } })).toContain("a leaf does not hold 2 paths");
  });

  it("refuses a flow that the path predicts wrong, in the two ways", () => {
    const record = holds(64);
    const swap = (index: number, change: Partial<PathRecord["flows"][number]>): PathRecord => ({ ...record, flows: record.flows.map((flow, at) => (at === index ? { ...flow, ...change } : flow)) });
    expect(pathRecordProblems(swap(0, { longestMs: 104 }))).toEqual(["the flow 20000 is on the failed path, and it stopped for 104 ms, not 5850 ms or more"]);
    expect(pathRecordProblems(swap(0, { to: null }))).toEqual(["the flow 20000 did not start again after the path healed"]);
    expect(pathRecordProblems(swap(127, { longestMs: 6_000 }))).toEqual(["the flow 20127 is on a healthy path, and it stopped for 6000 ms"]);
    expect(pathRecordProblems(swap(127, { error: "ECONNRESET", echoes: 0 }))).toEqual(["the flow 20127 failed with ECONNRESET", "the flow 20127 got no line"]);
  });

  it("refuses a new connection that does not follow its path, or that is not in the fault", () => {
    const record = holds(64);
    const redials = (change: (redial: PathRecord["redials"][number], index: number) => Partial<PathRecord["redials"][number]>): PathRecord => ({
      ...record,
      redials: record.redials.map((redial, index) => ({ ...redial, ...change(redial, index) })),
    });
    expect(pathRecordProblems(redials((_, index) => (index === 0 ? { connectedMs: 2 } : {})))).toEqual(["the new connection from the port 20500 connected through the failed path"]);
    expect(pathRecordProblems(redials((_, index) => (index === 127 ? { connectedMs: null } : {})))).toEqual(["the new connection from the port 20627 did not connect on a healthy path"]);
    expect(pathRecordProblems(redials(() => ({ start: 7_500 })))).toEqual(["a new connection was not in the time of the fault"]);
  });

  it("refuses a fault that did nothing, and a route or a session that changed", () => {
    const record = holds(64);
    expect(pathRecordProblems({ ...record, drops: 0 })).toEqual(["spine1 dropped no packet"]);
    expect(pathRecordProblems({ ...record, routeChanges: 2 })).toEqual(["2 routes changed, and the fault changes no route"]);
    const after = { ...record.sessions.after, leaf2: { up: 1, established: 2 } };
    expect(pathRecordProblems({ ...record, sessions: { ...record.sessions, after } })).toEqual(["the BGP sessions of leaf2 changed"]);
    expect(pathRecordProblems({ ...record, code: { commit: COMMIT, dirty: true } })).toHaveLength(1);
  });

  it("holds a control to no stop of a flow and to a connection for each new port", () => {
    const quiet = holds(0);
    const control: PathRecord = { ...quiet, fault: "none", failed: null, healed: null, drops: null, flows: quiet.flows.map((flow) => ({ ...flow, request: "spine1", reply: "spine1" })) };
    expect(pathRecordProblems(control)).toEqual([]);
    expect(pathShareOf(control)).toMatchObject({ predicted: 0, stopped: 0, escaped: FLOWS });
    expect(pathRecordProblems({ ...control, redials: control.redials.map((redial) => ({ ...redial, connectedMs: null })) })).toHaveLength(FLOWS);
  });
});

describe("the reading of the client", () => {
  const reading: FlowsReading = {
    origin: 1e9,
    end: 11e9,
    flows: [
      { port: 1, echoes: 5, last: 10.9e9, longest: 0.2e9, from: 2e9, to: 2.2e9, error: null },
      { port: 2, echoes: 3, last: 3e9, longest: 0.1e9, from: 2e9, to: 2.1e9, error: "ETIMEDOUT" },
      { port: 3, echoes: 0, last: null, longest: 0, from: null, to: null, error: null },
    ],
    redials: [
      { port: 4, start: 4e9, connected: 4.0012e9, error: null },
      { port: 5, start: 4e9, connected: null, error: "limit" },
    ],
  };
  const path = (port: number): FlowPath => ({ port, request: "spine1", reply: "spine2" });

  it("counts an interval that is open at the end, also of a flow with no line", () => {
    expect(pathFlowsOf([path(1), path(2), path(3)], reading)).toEqual([
      { ...path(1), echoes: 5, longestMs: 200, from: 1_000, to: 1_200, error: null },
      { ...path(2), echoes: 3, longestMs: 8_000, from: 2_000, to: null, error: "ETIMEDOUT" },
      { ...path(3), echoes: 0, longestMs: 10_000, from: 0, to: null, error: null },
    ]);
    expect(() => pathFlowsOf([path(9)], reading)).toThrow("port 9");
  });

  it("gives the time of each new connection", () => {
    expect(pathRedialsOf([path(4), path(5)], reading)).toEqual([
      { ...path(4), start: 3_000, connectedMs: 1.2 },
      { ...path(5), start: 3_000, connectedMs: null },
    ]);
    expect(() => pathRedialsOf([path(9)], reading)).toThrow("port 9");
  });
});

describe("the program of the flows", () => {
  const folder = mkdtempSync(join(tmpdir(), "harness-path-"));
  const sink = join(folder, "sink.mjs");
  const flows = join(folder, "flows.mjs");
  writeFileSync(sink, FABRIC_SINK_SCRIPT);
  writeFileSync(flows, PATH_FLOWS_SCRIPT);
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  it("parses on Node.js", () => {
    expect(() => execFileSync(process.execPath, ["--check", flows], { stdio: "pipe" })).not.toThrow();
  });

  it("gives a reading of each flow and of each new connection, each from its own port", async () => {
    // The ports are below 32768. Linux gives the ports from there up to other programs, and a taken port fails a connection.
    const port = 20_000 + Math.floor(Math.random() * 5_000);
    const first = 25_000 + Math.floor(Math.random() * 7_000);
    const target = spawn(process.execPath, [sink, String(port)], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      await new Promise<void>((resolve) => target.stdout.once("data", () => resolve()));
      const text = await new Promise<string>((resolve, reject) =>
        execFile(process.execPath, [flows, "127.0.0.1", port, first, 3, first + 10, 20, 200, 500, 800].map(String), (error, stdout) => (error === null ? resolve(stdout) : reject(error))),
      );
      const reading = JSON.parse(text) as FlowsReading;
      const paths = [0, 1, 2].map((index): FlowPath => ({ port: first + index, request: "spine1", reply: "spine1" }));
      expect(reading.flows.map((flow) => flow.error)).toEqual([null, null, null]);
      const seen = pathFlowsOf(paths, reading);
      expect(seen.every((flow) => flow.error === null && flow.echoes >= 5 && flow.longestMs < 700)).toBe(true);
      expect(reading.redials.map((redial) => redial.error)).toEqual([null, null, null]);
      const redials = pathRedialsOf(paths.map((path) => ({ ...path, port: path.port + 10 })), reading);
      expect(redials.every((redial) => redial.connectedMs !== null && redial.start >= 190)).toBe(true);
    } finally {
      target.kill();
    }
  }, 15_000);
});
