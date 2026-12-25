import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttp } from "node:http";
import { createServer, type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { frrConf } from "./fabric.ts";
import { SITES_CLIENT_SCRIPT, SITES_IMAGES, cutSite, detourAt, echoReplies, echoTrip, failedLink, linkDrops } from "./sites-lab.ts";
import {
  MEMORY_LIMIT_MB,
  SITES,
  SITES_FABRIC,
  SITES_RECORD_FORMAT,
  SITE_ADDRESS,
  SITE_LINKS,
  SITE_ROUTERS,
  STORE_ACKS,
  STORE_STREAMS,
  WORK_MS,
  WRITE_GAP_MS,
  ackTrip,
  needsB,
  settledAt,
  siteDelays,
  siteTrips,
  sitesRecordProblems,
  sitesTopology,
  streamOf,
  streamTimes,
  type SiteWrite,
  type SitesFault,
  type SitesRecord,
  type StoreStream,
} from "./sites.ts";

const BUILD = { tag: "loom-harness:0123456789ab", bases: [`alpine:3.23@sha256:${"a".repeat(64)}`], locks: {}, versions: {} };
const END = 12_000;
const MOVED = 1_300;

/** This function gives the writes of a stream that obeys the law: one write at a time, with the gap after each reply. */
const lawful = (name: StoreStream, fault: SitesFault): SiteWrite[] => {
  const acks = STORE_ACKS[name];
  const writes: SiteWrite[] = [];
  let start = -5_000;
  while (start < END - 1_000) {
    const law = ackTrip(acks, siteTrips(fault === "none" || start < 0 ? "direct" : "detour")) + 5;
    // the first write that needs b after the fault waits for the retransmission after the move
    const lost = fault === "fail" && needsB(acks) && start + law >= 0 && start < MOVED;
    const ms = lost ? 2_400 - start : law;
    writes.push({ start, ms });
    start += ms + WRITE_GAP_MS;
  }
  return writes;
};

const sampleOf = (fault: SitesFault, change: Partial<SitesRecord> = {}): SitesRecord => ({
  format: SITES_RECORD_FORMAT,
  fault,
  at: "2026-12-22T00:00:00.000Z",
  code: { commit: "0123456789abcdef0123456789abcdef01234567", dirty: false },
  substrate: { layer: "E3" } as SitesRecord["substrate"],
  images: { harness: { tag: BUILD.tag, build: BUILD }, valkey: { tag: SITES_IMAGES.valkey } },
  containerlab: "0.82.0",
  links: SITE_LINKS,
  faulted: fault === "none" ? null : { t0: 0, t1: 40 },
  moved: { fail: { a: MOVED - 100, b: MOVED }, move: { a: 60, b: 90 }, none: { a: null, b: null } }[fault],
  drops: fault === "fail" ? 40 : null,
  trips: { before: { b: 40.3, c: 80.2 }, after: fault === "none" ? { b: 40.3, c: 80.2 } : { b: 140.4, c: 80.2 } },
  streams: Object.fromEntries(STORE_STREAMS.map((name) => [name, { writes: lawful(name, fault), errors: [], stopped: END }])) as unknown as SitesRecord["streams"],
  end: END,
  memory: { total: 16_000, used: 6_000 },
  ...change,
});

const withStream = (record: SitesRecord, name: StoreStream, writes: readonly SiteWrite[], errors: readonly string[] = []): SitesRecord => ({
  ...record,
  streams: { ...record.streams, [name]: { writes, errors, stopped: END } },
});

describe("the plan of the three sites", () => {
  it("gives each link its round trip, half at each end", () => {
    const end = (site: "a" | "b" | "c", device: string): number => siteDelays(site)[device]!;
    expect(end("a", "eth1") + end("b", "eth1")).toBe(SITE_LINKS.ab);
    expect(end("a", "eth2") + end("c", "eth1")).toBe(SITE_LINKS.ac);
    expect(end("b", "eth2") + end("c", "eth2")).toBe(SITE_LINKS.bc);
  });

  it("wires each router to each other router and to its site", () => {
    const text = sitesTopology("lab", "/tmp/lab", { router: "frr", host: "harness" });
    const links = [...text.matchAll(/endpoints: \["([^"]+)", "([^"]+)"\]/g)].map((found) => `${found[1]} ${found[2]}`);
    expect(links).toEqual(["ra:eth1 rb:eth1", "ra:eth2 rc:eth1", "rb:eth2 rc:eth2", "ra:eth3 a:eth1", "rb:eth3 b:eth1", "rc:eth3 c:eth1"]);
    // the two ends of each link between routers are in one /31 network
    const address = (end: string): number => {
      const [router, device] = end.split(":");
      const found = Object.values(SITE_ROUTERS).find((each) => each.name === router)!.interfaces[device!]!;
      return found.split("/")[0]!.split(".").reduce((sum, part) => sum * 256 + Number(part), 0);
    };
    for (const link of links.slice(0, 3)) {
      const [x, y] = link.split(" ").map(address);
      expect(x! ^ y!).toBe(1);
    }
  });

  it("gives each router a session with each other router, with BFD", () => {
    for (const site of SITES) {
      const conf = frrConf(SITE_ROUTERS[site], SITES_FABRIC);
      expect(conf.match(/remote-as/g)).toHaveLength(2);
      expect(conf.match(/bfd profile fast/g)).toHaveLength(2);
      expect(conf).toContain(`network ${SITE_ADDRESS[site].replace(/\d+$/, "0")}/24`);
      expect(conf).toContain("transmit-interval 500");
    }
  });
});

describe("the law of the acknowledgements", () => {
  it("gives each stream its round trip on the two routes", () => {
    const table = STORE_STREAMS.map((name) => [name, ackTrip(STORE_ACKS[name], siteTrips("direct")), ackTrip(STORE_ACKS[name], siteTrips("detour")), needsB(STORE_ACKS[name])]);
    expect(table).toEqual([
      ["etcd", 40, 80, false],
      ["valkey-wait-1", 40, 80, false],
      ["valkey-wait-2", 80, 140, true],
      ["postgres-first-b", 40, 140, true],
      ["postgres-any-1", 40, 80, false],
      ["kafka-acks-all", 80, 140, true],
    ]);
  });

  it("takes the k-th shortest round trip: a larger count is never faster, and a longer trip is never faster", () => {
    const both = { of: ["b", "c"] as const };
    for (const b of [0, 9, 40, 100, 141]) {
      for (const c of [0, 10, 40, 80, 500]) {
        const one = ackTrip({ ...both, count: 1 }, { b, c });
        expect(one).toBe(Math.min(b, c));
        expect(ackTrip({ ...both, count: 2 }, { b, c })).toBe(Math.max(b, c));
        for (const more of [0, 1, 70]) expect(ackTrip({ ...both, count: 1 }, { b: b + more, c })).toBeGreaterThanOrEqual(one);
      }
    }
  });

  it("refuses a count above the replicas", () => {
    expect(() => ackTrip({ of: ["b"], count: 2 }, { b: 1, c: 1 })).toThrow(RangeError);
  });
});

describe("the reading of a client", () => {
  it("joins each write with its reply, and ignores the lines after the end", () => {
    const line = (ev: string, t: number, n?: number): string => JSON.stringify({ ev, t: t * 1e6, n });
    const text = ["a log line", line("sent", 900, 1), line("ack", 941.26, 1), line("sent", 1_200, 2), line("fail", 1_210, 2), line("sent", 1_300, 3), line("done", 1_400), line("fail", 1_401, 3)].join("\n");
    const stream = streamOf(text, 1_000 * 1e6);
    expect(stream.writes).toEqual([
      { start: -100, ms: 41.3 },
      { start: 200, ms: null },
      { start: 300, ms: null },
    ]);
    expect(stream.errors).toHaveLength(1);
    expect(stream.stopped).toBe(400);
  });

  it("gives no median for a short stream, and counts an open write to the stop of its client", () => {
    const run = { moved: { a: null, b: null }, end: 5_000 };
    const writes = [{ start: 1_000, ms: null }];
    // the other clients stop later, and that time is no wait of this write
    expect(streamTimes(run, { writes, errors: [], stopped: 1_038 })).toEqual({ before: null, longest: 38, after: null, fastest: { before: null, after: null } });
    expect(streamTimes(run, { writes, errors: [], stopped: null })).toEqual({ before: null, longest: 4_000, after: null, fastest: { before: null, after: null } });
  });
});

/** The writes of the two streams of Valkey after the move of the route, from the CI run 51066178436: the start and the time in ms. */
const MOVED_WRITES = {
  "valkey-wait-1": [[2302, 80.3], [2682.7, 80.3], [3063.3, 80.3], [3444, 80.3], [3824.7, 166.7], [4291.8, 97.5], [4689.7, 141.3], [5131.3, 80.5], [5512.2, 80.3], [5892.7, 80.3], [6273.3, 120.3], [6694, 140.4], [7134.8, 80.4], [7515.3, 80.3], [7896, 80.4], [8276.8, 120.8], [8698.1, 140.3], [9138.5, 80.5], [9519.4, 80.3], [9899.8, 80.3], [10280.6, 120.2], [10701.2, 140.4], [11142.1, 80.4], [11522.9, 80.4], [11903.7, 80.5]],
  "valkey-wait-2": [[2302, 140.4], [2742.7, 226.5], [3269.3, 140.3], [3710.1, 218.4], [4228.9, 140.4], [4669.7, 169.2], [5139.3, 272.7], [5712.3, 220.5], [6233.2, 140.3], [6673.9, 174.5], [7148.9, 266.4], [7715.7, 220.1], [8237.2, 140.4], [8678, 179], [9157.3, 261.7], [9719.3, 220.6], [10240.4, 140.4], [10681.2, 182.7], [11164.3, 258.2], [11722.9, 220.7]],
} as const;

describe("the shared connection of a replica", () => {
  const record = sampleOf("move");
  const writes = (name: keyof typeof MOVED_WRITES, change: (ms: number) => number = (ms) => ms): SiteWrite[] => [
    ...record.streams[name].writes.filter((write) => write.start < 0),
    ...MOVED_WRITES[name].map(([start, ms]) => ({ start, ms: change(ms) })),
  ];

  it("finds no problem in the writes that a run measured, with their held replies", () => {
    const run = withStream(withStream(record, "valkey-wait-2", writes("valkey-wait-2")), "valkey-wait-1", writes("valkey-wait-1"));
    expect(streamTimes(run, run.streams["valkey-wait-2"]).after).toBeGreaterThan(140 + WORK_MS);
    expect(sitesRecordProblems(run)).toEqual([]);
  });

  it("finds a stream whose fastest write also waits, and a stream that is faster than its round trip", () => {
    expect(sitesRecordProblems(withStream(record, "valkey-wait-2", writes("valkey-wait-2", (ms) => ms + 40)))).toEqual([expect.stringMatching(/^valkey-wait-2: the fastest write takes 180.3 ms after/)]);
    expect(sitesRecordProblems(withStream(record, "valkey-wait-2", writes("valkey-wait-1")))).toEqual([expect.stringMatching(/45 ms before the fault, not 80 ms/), expect.stringMatching(/80.4 ms after the fault, not 140 ms/)]);
  });

  it("gives no other stream the time of a held reply", () => {
    expect(sitesRecordProblems(withStream(record, "kafka-acks-all", writes("valkey-wait-2"))).join("\n")).toMatch(/^kafka-acks-all: a write takes .* ms after the fault, not 140 ms to 175 ms/);
  });
});

describe("the problems of a record", () => {
  it.each(["fail", "move", "none"] as const)("finds none in a lawful run of `%s`", (fault) => {
    expect(sitesRecordProblems(sampleOf(fault))).toEqual([]);
  });

  it("finds a stream that needs b and that did not wait for the failed route", () => {
    const record = sampleOf("fail");
    const fast = withStream(record, "postgres-first-b", record.streams["postgres-any-1"].writes);
    expect(sitesRecordProblems(fast)).toEqual([expect.stringMatching(/^postgres-first-b: a write takes 85 ms after/), expect.stringMatching(/^postgres-first-b: the longest write took 85 ms/)]);
  });

  it("finds a stream that does not need b and that waited", () => {
    const record = sampleOf("fail");
    const slow = withStream(record, "etcd", record.streams["postgres-first-b"].writes);
    expect(sitesRecordProblems(slow)).toEqual([expect.stringMatching(/^etcd: a write takes 145 ms after/), expect.stringMatching(/^etcd: a write waited .* does not need/)]);
  });

  it("finds a stall in a planned move, for each stream", () => {
    for (const name of STORE_STREAMS) {
      const record = sampleOf("move");
      const writes = record.streams[name].writes.map((write, index, all) => (index === all.findIndex((each) => each.start > 0) ? { ...write, ms: 1_200 } : write));
      expect(sitesRecordProblems(withStream(record, name, writes))).toEqual([expect.stringMatching(new RegExp(`^${name}: a write waited 1200 ms`))]);
    }
  });

  it("finds a write that did not end after the recovery of TCP", () => {
    const record = sampleOf("fail");
    const writes = record.streams["kafka-acks-all"].writes.filter((write) => write.start < 0);
    const problems = sitesRecordProblems(withStream(record, "kafka-acks-all", [...writes, { start: 50, ms: null }]));
    expect(problems).toEqual([expect.stringMatching(/less than 4 writes after/), expect.stringMatching(/the longest write took 11950 ms/)]);
  });

  it("finds a failed write", () => {
    const record = sampleOf("none");
    expect(sitesRecordProblems(withStream(record, "etcd", record.streams.etcd.writes, ["no leader"]))).toEqual(["etcd: 1 writes failed, the first with no leader"]);
  });

  it.each([
    ["a route that moved with no fault", "none", { moved: { a: 5, b: null } }, /the route of a moved with no fault/],
    ["a route that did not move", "move", { moved: { a: null, b: 90 } }, /the route of a did not move/],
    ["a move by the hold timer of BGP", "fail", { moved: { a: 5_800, b: 1_300 } }, /the route of a moved 5800 ms after the fault/],
    ["a slow command", "move", { moved: { a: 60, b: 1_900 } }, /the route of b moved 1900 ms after the command/],
    ["a link that dropped nothing", "fail", { drops: 0 }, /dropped no packet/],
    ["a delay that is not on the link", "none", { trips: { before: { b: 0.2, c: 80.2 }, after: { b: 40.3, c: 80.2 } } }, /the round trip to b before the fault is 0.2 ms, not 40 ms/],
    ["a lab that does not fit", "none", { memory: { total: 16_000, used: MEMORY_LIMIT_MB + 1 } }, /the host uses/],
    ["a checkout with changes", "none", { code: { commit: "0123456789abcdef0123456789abcdef01234567", dirty: true } }, /changes/],
    ["an image with no digest", "none", { images: { valkey: { tag: "valkey/valkey:9.1" } } }, /the image valkey/],
  ] as const)("finds %s", (_, fault, change, problem) => {
    expect(sitesRecordProblems(sampleOf(fault, change as Partial<SitesRecord>)).join("\n")).toMatch(problem);
  });

  it("gives the streams the time of the recovery of TCP", () => {
    expect(settledAt({ a: 1_000, b: 1_500 })).toBe(settledAt({ a: 1_500, b: 1_000 }));
    // the hold of a run is 12 s, thus the slowest move leaves time for a median
    expect(settledAt({ a: 1_800, b: 1_800 })).toBeLessThan(6_000);
  });
});

describe("the parts of the lab", () => {
  it("reads the average round trip of iputils and of BusyBox", () => {
    expect(echoTrip("rtt min/avg/max/mdev = 40.1/40.25/40.9/0.2 ms")).toBe(40.25);
    expect(echoTrip("round-trip min/avg/max = 80.100/80.300/81.000 ms")).toBe(80.3);
    expect(() => echoTrip("5 packets transmitted, 0 received")).toThrow(/no round trip/);
    expect(echoReplies("2 packets transmitted, 0 received, 100% packet loss, time 1001ms")).toBe(0);
    expect(echoReplies("2 packets transmitted, 1 packets received, 50% packet loss")).toBe(1);
    for (const text of ["", "sh: ping: not found"]) expect(() => echoReplies(text)).toThrow(/no count of replies/);
  });

  it("drops the packets of the direct link alone, and heals with the same rules", () => {
    expect(failedLink("fail").split("\n")).toEqual(["*filter", "-I INPUT -i eth1 -j DROP", "-I OUTPUT -o eth1 -j DROP", "-I FORWARD -i eth1 -j DROP", "-I FORWARD -o eth1 -j DROP", "COMMIT", ""]);
    expect(failedLink("heal")).toBe(failedLink("fail").replaceAll("-I ", "-D "));
    expect(linkDrops("[3:180] -A INPUT -i eth1 -j DROP\n[4:200] -A FORWARD -o eth1 -j DROP\n[9:900] -A FORWARD -i eth2 -j DROP")).toBe(7);
  });

  it("cuts site a from the two other sites, and keeps the packets of its router", () => {
    expect(cutSite("fail").split("\n")).toEqual(["*filter", "-I FORWARD -i eth1 -j DROP", "-I FORWARD -o eth1 -j DROP", "-I FORWARD -i eth2 -j DROP", "-I FORWARD -o eth2 -j DROP", "COMMIT", ""]);
    expect(cutSite("heal")).toBe(cutSite("fail").replaceAll("-I ", "-D "));
    const counts = "[4:200] -A FORWARD -o eth1 -j DROP\n[9:900] -A FORWARD -i eth2 -j DROP\n[1:80] -A FORWARD -o eth2 -j DROP";
    expect([linkDrops(counts, "eth1"), linkDrops(counts, "eth2")]).toEqual([4, 10]);
  });

  it("finds the first route through c after the fault", () => {
    const route = { leaf: "a", prefix: "10.80.2.0/24", deleted: false, via: "10.0.81.1", dev: "eth2" };
    const routes = [
      { ...route, t: 5 },
      { ...route, t: 11, leaf: "b", prefix: "10.80.1.0/24" },
      { ...route, t: 12, dev: "eth1" },
      { ...route, t: 13, deleted: true },
      { ...route, t: 14 },
    ];
    expect(detourAt(routes, "a", 10)).toBe(14);
    expect(detourAt(routes, "b", 10)).toBe(11);
    expect(detourAt(routes, "b", 11)).toBeNull();
  });

  /** This function starts the client on a server for a short time, and gives its reading. */
  const clientOn = async (server: Server, store: "etcd" | "valkey", ...rest: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), "sites-client-"));
    try {
      const file = join(dir, "client.mjs");
      writeFileSync(file, SITES_CLIENT_SCRIPT);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const child = spawn(process.execPath, [file, store, "127.0.0.1", String((server.address() as AddressInfo).port), "10", "700", ...rest], { stdio: ["ignore", "pipe", "inherit"] });
      let text = "";
      child.stdout.on("data", (chunk: Buffer) => (text += chunk.toString()));
      const code = await new Promise((resolve) => child.on("close", resolve));
      expect(code).toBe(0);
      return streamOf(text, 0);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("writes to Valkey with SET and WAIT, also when the reply comes in two parts", async () => {
    const seen: string[] = [];
    const server = createServer((socket) => {
      socket.on("data", (chunk) => {
        seen.push(chunk.toString());
        socket.write("+OK\r\n");
        setTimeout(() => socket.write(":2\r\n"), 5);
      });
      socket.on("error", () => undefined);
    });
    const stream = await clientOn(server, "valkey", "2");
    expect(seen[0]).toBe("SET sites 1\r\nWAIT 2 0\r\n");
    expect(stream.errors).toEqual([]);
    expect(stream.writes.filter((write) => write.ms !== null).length).toBeGreaterThan(1);
  });

  it("puts a key through the JSON gateway of etcd, and gives an error of the server", async () => {
    const bodies: string[] = [];
    const server = createHttp((request, response) => {
      let body = "";
      request.on("data", (chunk: Buffer) => (body += chunk.toString()));
      request.on("end", () => {
        bodies.push(`${request.method} ${request.url} ${body}`);
        response.statusCode = bodies.length === 2 ? 503 : 200;
        response.end(bodies.length === 2 ? "no leader" : "{}");
      });
    });
    const stream = await clientOn(server, "etcd");
    expect(bodies[0]).toBe(`POST /v3/kv/put ${JSON.stringify({ key: "c2l0ZXM=", value: "MQ==" })}`);
    expect(stream.errors).toEqual([expect.stringContaining("no leader")]);
    expect(stream.writes.filter((write) => write.ms !== null).length).toBeGreaterThan(1);
  });
});
