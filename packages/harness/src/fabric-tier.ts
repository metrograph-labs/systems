import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { valueIn } from "@mark1russell7/quantity";
import type { StartedTestContainer } from "testcontainers";
import type { Fabric } from "./cell.ts";
import {
  FABRIC_TARGET,
  FRR_IMAGE,
  ROUTERS,
  laterMove,
  leafRouteAfter,
  openFabric,
  type FabricLab,
  type LeafSessions,
  type SilenceDrops,
} from "./fabric.ts";
import { buildRecordOf, harnessImage, shippedSource, type BuildRecord } from "./image.ts";
import { STOP, containers, output } from "./lab.ts";
import { DIRTY, commitProblems, imagePinProblems, type RecordCode } from "./pins.ts";
import { substrateHere, type Substrate } from "./substrate.ts";

/**
 * The fabric tier applies a fault to the routed fabric of `fabric.ts` (layer E3), and records what the routers and a
 * stream of datagrams did. Four routers of FRRouting, two leaves and two spines, run eBGP under containerlab. A client
 * behind leaf1 sends a numbered UDP datagram to a target behind leaf2 each 50 ms. The path goes through spine1. On one
 * TCP connection, the client also sends each number as a line, and the target sends the line back.
 *
 * Each fault uses the silence of `fabric.ts`: the injector drops each packet of spine1 in one commit, and the links stay
 * up. Thus only a timer of the routers can see the fault: the BGP hold timer, or BFD when the lab operates it.
 *
 * - `stall` silences spine1 for `ms`, then ends the silence. Under the hold time, no route changes.
 * - `blackhole` silences spine1 until each leaf moves its route to spine2. Then the stream goes through spine2.
 * - `route-flap` is a blackhole, then the end of the silence, until each leaf is back on spine1.
 *
 * The tier needs Docker, containerlab and sudo on a Linux host. Thus it operates only in CI, in the workflow `fabric.yml`.
 */

/** The format of a record of the fabric tier. */
export const FABRIC_RECORD_FORMAT = "harness-fabric/1";

/** The kinds of fault that the fabric tier applies. */
export type FabricFaultKind = "stall" | "blackhole" | "route-flap";

/** The kinds of fault that the fabric tier applies, in a stable sequence. The rig `systems.fabric-tier` names the same kinds. */
export const FABRIC_TIER_FAULTS: readonly FabricFaultKind[] = ["stall", "blackhole", "route-flap"];

/**
 * A fault of the fabric tier, as data. This type is local to the harness at this time. SYS-92 moves the faults of a
 * topology to `@mark1russell7/rigor-chaos`.
 */
export type FabricFault =
  | { readonly kind: "stall"; readonly ms: number }
  | { readonly kind: "blackhole" }
  | { readonly kind: "route-flap" };

/** A control of the fabric tier: no fault for `ms`. A self-test compares a fault with it. */
export interface FabricControl {
  readonly kind: "none";
  readonly ms: number;
}

/**
 * The BGP timers of the tier: keepalive 2 s, hold 6 s, and no BFD. Only the hold timer detects a silence, thus a move
 * comes 4 s to 6 s after the start of a silence.
 */
export const FABRIC_TIER_TIMERS: Fabric = { keepalive: { value: 2, unit: "s" }, hold: { value: 6, unit: "s" }, bfd: null };

/**
 * The timers of the tier with BFD: the same BGP timers, and BFD at 240 ms times 3. FRRouting sends each BFD packet at 75 %
 * to 100 % of its interval. Thus the last packet came less than 240 ms before a silence. BFD detects 0.48 s to 0.72 s
 * after the start of the silence. The hold timer cannot expire in that time.
 */
export const FABRIC_TIER_BFD_TIMERS: Fabric = { ...FABRIC_TIER_TIMERS, bfd: { interval: { value: 240, unit: "ms" }, multiplier: 3 } };

/** The image of the client and the target of the stream: Node.js 24.21.0, pinned by digest. */
export const FABRIC_STREAM_IMAGE = "node:24.21.0-alpine@sha256:ebfe2f90462722a7a4de65e91990e97fe0d401c70e0e762c5b53302f905ec1c1";

/** The port of the target of the stream, for UDP and for TCP. */
export const FABRIC_STREAM_PORT = 9000;

/** The client sends one datagram in each interval of this length in ms. */
export const FABRIC_STREAM_INTERVAL_MS = 50;

/** The folder of the scripts of the stream in the client and in the target. */
const SCRIPTS = "/opt/fabric";
/** The client starts the stream when this file exists. */
const GO = "/tmp/fabric-go";
/** A record holds each interval between two datagrams that is longer than this time in ms: two intervals of the stream. */
const GAP_MS = 2 * FABRIC_STREAM_INTERVAL_MS;
/** The stream operates for this time in ms before a fault, thus a record shows the stream before the fault. */
const LEAD_MS = 1_000;
/** The stream operates for this time in ms after a stall or a route flap, thus a record shows the stream after the fault. */
const TAIL_MS = 2_000;
/** After the TCP connection recovers, a blackhole holds the silence for this time in ms, thus a record shows the stream on spine2. */
const RESUME_MS = 1_000;
/**
 * The limit in ms for the first echo of TCP after a move. The retransmission timer doubles, thus the outage can double
 * before the next firing. That is approximately 6 s after the move of the hold timer.
 */
const RECOVER_MS = 12_000;
/** The limit in ms for the move of each leaf after the start of a silence: the hold time of 6 s, with a margin. */
const MOVE_MS = 15_000;
/** The limit in ms for the first datagram of the stream after its start. */
const FIRST_MS = 10_000;
const POLL_MS = 50;

/**
 * The target of the stream writes one JSON line for each datagram: its number and its time on CLOCK_MONOTONIC in ns.
 * `process.hrtime` of Node.js reads CLOCK_MONOTONIC. The clock is the same in each container and on the host. On TCP, the
 * target sends each byte back.
 */
export const FABRIC_SINK_SCRIPT: string = String.raw`import { createSocket } from "node:dgram";
import { createServer } from "node:net";
const port = Number(process.argv[2]);
const socket = createSocket("udp4");
socket.on("message", (data) => {
  const t = process.hrtime.bigint();
  const seq = Number(data.toString("utf8"));
  if (Number.isInteger(seq)) process.stdout.write('{"ev":"got","seq":' + seq + ',"t":' + t + '}\n');
});
const echo = createServer((peer) => {
  peer.setNoDelay(true);
  peer.on("error", () => undefined);
  peer.pipe(peer);
});
socket.bind(port, () => echo.listen(port, "0.0.0.0", () => process.stdout.write('{"ev":"ready","port":' + port + '}\n')));
`;

/**
 * The client of the stream waits for the file of its fourth argument. Then it sends a datagram with the next number
 * each interval of its third argument in ms, on a schedule from its start. A send that fails does not stop the stream.
 * It also writes each number as a line on one TCP connection, and prints one JSON line for each line that comes back.
 */
export const FABRIC_STREAM_SCRIPT: string = String.raw`import { createSocket } from "node:dgram";
import { existsSync } from "node:fs";
import { connect } from "node:net";
const [host, portText, intervalText, go] = process.argv.slice(2);
const port = Number(portText);
const interval = BigInt(Number(intervalText) * 1000000);
const socket = createSocket("udp4");
socket.on("error", () => undefined);
const start = () => {
  const origin = process.hrtime.bigint();
  process.stdout.write('{"ev":"go","t":' + origin + '}\n');
  const tcp = connect({ host, port, noDelay: true });
  let rest = "";
  tcp.setEncoding("utf8");
  tcp.on("data", (chunk) => {
    const t = process.hrtime.bigint();
    const lines = (rest + chunk).split("\n");
    rest = lines.pop();
    for (const line of lines) process.stdout.write('{"ev":"echo","seq":' + line + ',"t":' + t + '}\n');
  });
  tcp.on("error", (error) => process.stdout.write('{"ev":"tcp-error","errno":"' + error.code + '","t":' + process.hrtime.bigint() + '}\n'));
  let seq = 0;
  const tick = () => {
    socket.send(String(seq), port, host, () => undefined);
    if (tcp.writable) tcp.write(seq + "\n");
    seq += 1;
    const next = origin + BigInt(seq) * interval;
    setTimeout(tick, Math.max(0, Number(next - process.hrtime.bigint()) / 1e6));
  };
  tick();
};
const wait = () => (existsSync(go) ? start() : setTimeout(wait, 100));
wait();
`;

/** An arrival is one datagram of the stream at the target: its number and its time on CLOCK_MONOTONIC in ns. */
export interface FabricArrival {
  readonly seq: number;
  readonly t: number;
}

/**
 * This function reads one line of the stream, or it gives null for another line. The target writes `got` for each
 * datagram, and the client writes `echo` for each line that comes back on TCP.
 */
export const arrivalOf = (line: string, event: "got" | "echo" = "got"): FabricArrival | null => {
  try {
    const value = JSON.parse(line) as { ev?: unknown; seq?: unknown; t?: unknown };
    return value.ev === event && Number.isInteger(value.seq) && typeof value.t === "number" ? { seq: value.seq as number, t: value.t } : null;
  } catch {
    return null;
  }
};

/** An error of the TCP connection of the stream, with its time on CLOCK_MONOTONIC in ns. */
export interface FabricTcpError {
  readonly errno: string;
  readonly t: number;
}

/** This function reads the line of an error of the TCP connection, or it gives null for another line. */
export const tcpErrorOf = (line: string): FabricTcpError | null => {
  try {
    const value = JSON.parse(line) as { ev?: unknown; errno?: unknown; t?: unknown };
    return value.ev === "tcp-error" && typeof value.errno === "string" && typeof value.t === "number" ? { errno: value.errno, t: value.t } : null;
  } catch {
    return null;
  }
};

/** The options of `openFabricLab`. */
export interface FabricLabOptions {
  /** The commit of the code that operates, and if its tracked files have changes. The record keeps it. */
  readonly code: RecordCode;
  /** The timers of the routers: `FABRIC_TIER_TIMERS` when the caller gives none. */
  readonly timers?: Fabric;
}

/** The image of the harness: its tag, and the record of its build. */
export interface FabricImage {
  readonly tag: string;
  readonly build?: BuildRecord;
}

/** A fabric tier lab holds the routers, the stream and the parts that stay the same from one fault to the next. */
export interface FabricTierLab {
  readonly fabric: FabricLab;
  /** These are the datagrams of the stream at the target, in the sequence of their arrival. */
  readonly arrivals: readonly FabricArrival[];
  /** These are the lines that came back to the client on TCP, in the sequence of their arrival. */
  readonly echoes: readonly FabricArrival[];
  /** These are the errors of the TCP connection. The client does not connect again. */
  readonly tcpErrors: readonly FabricTcpError[];
  readonly timers: Fabric;
  readonly image: FabricImage;
  readonly code: RecordCode;
  readonly substrate: Substrate;
  /** This method destroys the routers and stops each container of the lab. */
  close(): Promise<void>;
}

/** The two stamps of a command of the injector, in ms from the origin of a record. */
export interface FabricStamp {
  readonly t0: number;
  readonly t1: number;
}

/** The routes of one leaf in the window of a record. */
export interface FabricLeafRecord {
  readonly leaf: string;
  /** The time in ms from the start of the silence to the first route through spine2, or null. */
  readonly away: number | null;
  /** The time in ms from the start of the clear to the first route back through spine1, or null. */
  readonly back: number | null;
  /** The count of the changes of the route to the far network in the window. */
  readonly changes: number;
}

/** An interval between two datagrams of the stream that is longer than two intervals of the client. */
export interface FabricGap {
  /** The arrival of the datagram before the gap, in ms from the origin. */
  readonly at: number;
  readonly ms: number;
  /** The number of the datagram before the gap. */
  readonly after: number;
  /** The number of the datagram after the gap. */
  readonly before: number;
}

/** The stream of datagrams in the window of a record. */
export interface FabricStreamRecord {
  readonly intervalMs: number;
  readonly received: number;
  readonly firstSeq: number | null;
  readonly lastSeq: number | null;
  /** The count of the numbers from the first to the last that did not arrive. The client sends each number. */
  readonly lost: number;
  /** The arrival of the first datagram and of the last datagram in the window, in ms from the origin, or null. */
  readonly first: number | null;
  readonly last: number | null;
  /** The longest interval in ms between two datagrams in the window. */
  readonly longest: number;
  readonly gaps: readonly FabricGap[];
}

/** The TCP connection of the stream in the window of a record. */
export interface FabricTcpRecord {
  /** The count of the lines that came back to the client. */
  readonly echoes: number;
  /** The time in ms from the start of the silence to the first line that came back after the later move, or null. */
  readonly recovered: number | null;
  /** The first error of the connection from its start to the end of the window, or null. */
  readonly error: string | null;
}

/** A route line of a leaf in the window of a record, with its time in ms from the origin. */
export interface FabricRouteRecord {
  readonly leaf: string;
  readonly t: number;
  readonly deleted: boolean;
  readonly prefix: string;
  readonly via: string | null;
  readonly dev: string | null;
}

/** The record of one fault of the fabric tier. Each time is in ms from the origin: the start of the window. */
export interface FabricRecord {
  readonly format: typeof FABRIC_RECORD_FORMAT;
  readonly fault: FabricFault | FabricControl;
  /** The time when `runFabricFault` started the fault, in ISO 8601. */
  readonly at: string;
  readonly code: RecordCode;
  readonly substrate: Substrate;
  /** The image of the harness. The injector and the route monitors operate from it. */
  readonly image: FabricImage;
  /** The image of FRRouting and its digest. */
  readonly frr: { readonly image: string; readonly digest: string };
  readonly stream: FabricStreamRecord & { readonly image: string; readonly port: number };
  readonly tcp: FabricTcpRecord;
  readonly containerlab: string;
  readonly timers: { readonly keepaliveS: number; readonly holdS: number; readonly bfd: { readonly intervalMs: number; readonly multiplier: number } | null };
  /** The length of the window in ms. */
  readonly window: number;
  readonly injector: {
    readonly silence: FabricStamp | null;
    readonly clear: FabricStamp | null;
    /** The drops of the three rules of the silence, read before the clear. */
    readonly drops: SilenceDrops | null;
  };
  /** The time in ms from the later move of the two leaves to the first datagram after it and before the clear, or null. */
  readonly resumed: number | null;
  readonly leaves: readonly FabricLeafRecord[];
  readonly routes: readonly FabricRouteRecord[];
  /**
   * The BGP sessions of each leaf at the start and at the end of the window. For a blackhole, the tier reads the end
   * before the clear.
   */
  readonly sessions: {
    readonly before: Readonly<Record<string, LeafSessions>>;
    readonly after: Readonly<Record<string, LeafSessions>>;
  };
}

/** This function gives each problem of a fault of the fabric tier. An empty list means that the fault is correct. */
export const fabricFaultProblems = (fault: FabricFault | FabricControl): string[] => {
  const kind = (fault as { kind?: unknown }).kind;
  if (kind !== "none" && !FABRIC_TIER_FAULTS.includes(kind as FabricFaultKind)) {
    return [`the fabric tier does not apply the kind ${String(kind)}. It applies ${FABRIC_TIER_FAULTS.join(", ")} and the control none.`];
  }
  if (kind === "none" || kind === "stall") {
    const ms = (fault as { ms?: unknown }).ms;
    if (!(typeof ms === "number" && Number.isFinite(ms) && ms > 0)) return [`the ms of a ${kind} is a positive number, not ${String(ms)}`];
  }
  return [];
};

/**
 * This function gives the stream of a window from the arrivals of the target. `from` and `to` are times on
 * CLOCK_MONOTONIC in ns, and each time of the stream is in ms from `from`.
 */
export const fabricStreamOf = (arrivals: readonly FabricArrival[], from: number, to: number): FabricStreamRecord => {
  const inside = arrivals.filter((each) => each.t >= from && each.t <= to).sort((a, b) => a.t - b.t);
  const seqs = new Set(inside.map((each) => each.seq));
  const firstSeq = inside.length === 0 ? null : Math.min(...seqs);
  const lastSeq = inside.length === 0 ? null : Math.max(...seqs);
  const gaps: FabricGap[] = [];
  let longest = 0;
  for (let at = 1; at < inside.length; at += 1) {
    const [before, after] = [inside[at - 1]!, inside[at]!];
    const ms = (after.t - before.t) / 1e6;
    longest = Math.max(longest, ms);
    if (ms > GAP_MS) gaps.push({ at: msFrom(before.t, from), ms: round(ms), after: before.seq, before: after.seq });
  }
  return {
    intervalMs: FABRIC_STREAM_INTERVAL_MS,
    received: inside.length,
    firstSeq,
    lastSeq,
    lost: firstSeq === null || lastSeq === null ? 0 : lastSeq - firstSeq + 1 - seqs.size,
    first: inside.length === 0 ? null : msFrom(inside[0]!.t, from),
    last: inside.length === 0 ? null : msFrom(inside.at(-1)!.t, from),
    longest: round(longest),
    gaps,
  };
};

const round = (ms: number): number => Math.round(ms * 1_000) / 1_000;
const msFrom = (t: number, origin: number): number => round((t - origin) / 1e6);
const now = (): number => Number(process.hrtime.bigint());

/** This function gives a consumer of the log of a container that calls `take` for each whole line. */
const eachLine =
  (take: (line: string) => void) =>
  (stream: Readable): void => {
    let rest = "";
    stream.on("data", (chunk: Buffer | string) => {
      const lines = (rest + chunk.toString()).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) take(line);
    });
  };

/** This function waits until a value is not null, or until a limit in ms passes. Then it gives null. */
const until = async <T>(read: () => T | null, limitMs: number): Promise<T | null> => {
  const deadline = performance.now() + limitMs;
  for (;;) {
    const value = read();
    if (value !== null || performance.now() > deadline) return value;
    await sleep(POLL_MS);
  }
};

/**
 * This function opens the lab of the fabric tier. It builds the image of the harness once, and starts the target and
 * the client of the stream. Then it deploys the routers with the timers of the options, and starts the stream. The promise
 * rejects when the fabric is not ready, when no datagram arrives, or when no line comes back on TCP.
 */
export const openFabricLab = async (options: FabricLabOptions): Promise<FabricTierLab> => {
  const image = await harnessImage();
  const build = buildRecordOf(shippedSource("harness"));
  const { GenericContainer, Wait } = await containers();
  const opened: StartedTestContainer[] = [];
  const arrivals: FabricArrival[] = [];
  const echoes: FabricArrival[] = [];
  const tcpErrors: FabricTcpError[] = [];
  const timers = options.timers ?? FABRIC_TIER_TIMERS;
  let fabric: FabricLab | undefined;
  const close = async (): Promise<void> => {
    await fabric?.close();
    for (const container of opened.reverse()) await container.stop(STOP).catch(() => undefined);
  };
  try {
    const server = await new GenericContainer(FABRIC_STREAM_IMAGE)
      .withCopyContentToContainer([{ content: FABRIC_SINK_SCRIPT, target: `${SCRIPTS}/sink.mjs` }])
      .withCommand(["node", `${SCRIPTS}/sink.mjs`, String(FABRIC_STREAM_PORT)])
      .withWaitStrategy(Wait.forLogMessage(/"ev":"ready"/))
      .withLogConsumer(
        eachLine((line) => {
          const arrival = arrivalOf(line);
          if (arrival !== null) arrivals.push(arrival);
        }),
      )
      .start();
    opened.push(server);
    const client = await new GenericContainer(FABRIC_STREAM_IMAGE)
      .withCopyContentToContainer([{ content: FABRIC_STREAM_SCRIPT, target: `${SCRIPTS}/stream.mjs` }])
      .withCommand(["node", `${SCRIPTS}/stream.mjs`, FABRIC_TARGET, String(FABRIC_STREAM_PORT), String(FABRIC_STREAM_INTERVAL_MS), GO])
      .withLogConsumer(
        eachLine((line) => {
          const echo = arrivalOf(line, "echo");
          if (echo !== null) echoes.push(echo);
          const failed = tcpErrorOf(line);
          if (failed !== null) tcpErrors.push(failed);
        }),
      )
      .start();
    opened.push(client);
    const admin = await new GenericContainer(image).withNetworkMode(`container:${client.getId()}`).withPrivilegedMode().start();
    opened.push(admin);
    const injector = await new GenericContainer(image)
      .withNetworkMode(`container:${server.getId()}`)
      .withAddedCapabilities("NET_ADMIN", "NET_RAW")
      .start();
    opened.push(injector);
    fabric = await openFabric({ fabric: timers, image, client, server, admin, injector, opened, output });
    await fabric.ready();
    await output(client, ["touch", GO]);
    if ((await until(() => (arrivals.length > 0 ? true : null), FIRST_MS)) === null) {
      throw new Error(`openFabricLab: no datagram of the stream arrived in ${FIRST_MS} ms.`);
    }
    if ((await until(() => (echoes.length > 0 ? true : null), FIRST_MS)) === null) {
      throw new Error(`openFabricLab: no line came back on TCP in ${FIRST_MS} ms. The errors: ${tcpErrors.map((each) => each.errno).join(", ") || "none"}.`);
    }
    return {
      fabric,
      arrivals,
      echoes,
      tcpErrors,
      timers,
      image: { tag: image, ...(build === undefined ? {} : { build }) },
      code: options.code,
      substrate: substrateHere("E3"),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
};

/** This function gives the time of the first line that came back on TCP after an instant, or null. */
const echoAfter = (echoes: readonly FabricArrival[], after: number): number | null => echoes.find((each) => each.t > after)?.t ?? null;

/**
 * This function applies one fault, or the control, to the lab, and gives its record. It throws a `RangeError` for a
 * fault with problems. First it waits until each leaf is on spine1 with each session up. The window of the record starts
 * `LEAD_MS` before the fault.
 */
export const runFabricFault = async (lab: FabricTierLab, fault: FabricFault | FabricControl): Promise<FabricRecord> => {
  const problems = fabricFaultProblems(fault);
  if (problems.length > 0) throw new RangeError(`runFabricFault: ${problems.join(" ")}`);
  const { fabric } = lab;
  await fabric.ready();
  const at = new Date().toISOString();
  const before = await fabric.bgp();
  const origin = now();
  await sleep(LEAD_MS);
  let silence: { t0: number; t1: number } | null = null;
  let clear: { t0: number; t1: number } | null = null;
  let drops: SilenceDrops | null = null;
  let after: Readonly<Record<string, LeafSessions>> | undefined;
  switch (fault.kind) {
    case "none":
      await sleep(fault.ms);
      break;
    case "stall":
      silence = await fabric.silence();
      await sleep(fault.ms);
      drops = await fabric.drops();
      clear = await fabric.clear();
      await sleep(TAIL_MS);
      break;
    case "blackhole":
    case "route-flap": {
      silence = await fabric.silence();
      const t0 = silence.t0;
      // a leaf that does not move gives a record with no move: the gate reads it
      const moved = await until(() => laterMove(fabric.routes, t0), MOVE_MS);
      // the silence stays until TCP retransmits through spine2, thus the record shows the recovery with no help of the clear
      if (moved !== null) {
        await until(() => echoAfter(lab.echoes, moved), RECOVER_MS);
        await sleep(RESUME_MS);
      }
      drops = await fabric.drops();
      if (fault.kind === "blackhole") after = await fabric.bgp();
      clear = await fabric.clear();
      if (fault.kind === "route-flap") {
        await fabric.ready();
        await sleep(TAIL_MS);
      }
      break;
    }
  }
  after ??= await fabric.bgp();
  const end = now();

  const stamp = (pair: { t0: number; t1: number } | null): FabricStamp | null =>
    pair === null ? null : { t0: msFrom(pair.t0, origin), t1: msFrom(pair.t1, origin) };
  const routes = fabric.routes.filter((route) => route.t >= origin && route.t <= end);
  const leaves = ROUTERS.filter((router) => router.remote !== undefined).map((leaf): FabricLeafRecord => {
    const away = silence === null ? null : leafRouteAfter(routes, leaf.name, silence.t0, "spine2");
    const back = clear === null ? null : leafRouteAfter(routes, leaf.name, clear.t0, "spine1");
    return {
      leaf: leaf.name,
      away: away === null || silence === null ? null : round((away - silence.t0) / 1e6),
      back: back === null || clear === null ? null : round((back - clear.t0) / 1e6),
      changes: routes.filter((route) => route.leaf === leaf.name && route.prefix === leaf.remote).length,
    };
  });
  const moved = silence === null ? null : laterMove(routes, silence.t0);
  const resumedAt =
    moved === null || clear === null ? undefined : lab.arrivals.find((each) => each.t > moved && each.t < clear.t0)?.t;
  const recoveredAt = moved === null ? null : echoAfter(lab.echoes, moved);
  const { bfd } = lab.timers;
  const manifest = fabric.manifest();
  return {
    format: FABRIC_RECORD_FORMAT,
    fault,
    at,
    code: lab.code,
    substrate: lab.substrate,
    image: lab.image,
    frr: { image: FRR_IMAGE, digest: FRR_IMAGE.slice(FRR_IMAGE.indexOf("@") + 1) },
    stream: { ...fabricStreamOf(lab.arrivals, origin, end), image: FABRIC_STREAM_IMAGE, port: FABRIC_STREAM_PORT },
    tcp: {
      echoes: lab.echoes.filter((each) => each.t >= origin && each.t <= end).length,
      recovered: recoveredAt === null || recoveredAt > end || silence === null ? null : round((recoveredAt - silence.t0) / 1e6),
      error: lab.tcpErrors.find((each) => each.t <= end)?.errno ?? null,
    },
    containerlab: manifest.containerlab,
    timers: {
      keepaliveS: valueIn(lab.timers.keepalive, "s"),
      holdS: valueIn(lab.timers.hold, "s"),
      bfd: bfd === null ? null : { intervalMs: valueIn(bfd.interval, "ms"), multiplier: bfd.multiplier },
    },
    window: msFrom(end, origin),
    injector: { silence: stamp(silence), clear: stamp(clear), drops },
    resumed: resumedAt === undefined || moved === null ? null : round((resumedAt - moved) / 1e6),
    leaves,
    routes: routes.map((route) => ({ ...route, t: msFrom(route.t, origin) })),
    sessions: { before, after },
  };
};

/**
 * This function gives the latest recovery of TCP in ms after a silence starts, for a later move at `moved` ms. The
 * retransmission timer doubles from 200 ms. Thus the first firing after a move comes at most at two times that time and
 * 200 ms. The timer wheel can add one eighth. A margin of 200 ms holds the first send and the ladder of the target. That
 * ladder starts when only one leaf moved.
 */
export const tcpRecoveryLimit = (moved: number): number => 2 * moved * 1.125 + 400;

/** This function gives the later move of the two leaves in ms after the silence starts. It gives null when a leaf did not move. */
const laterAway = (record: FabricRecord): number | null => {
  const times = record.leaves.map((leaf) => leaf.away);
  return times.length > 0 && times.every((time) => time !== null) ? Math.max(...times) : null;
};

/**
 * This function gives each problem of the order of the three timers. It compares the record of a blackhole with BGP alone
 * with the record of the same blackhole with BFD. BFD moves each leaf before the hold timer moves one. In each record, TCP does not
 * fail, and it recovers after the later move, at the next firing of its retransmission timer. With BFD, TCP recovers
 * before the hold timer moves a leaf. An empty list means that the order holds.
 */
export const detectorOrderProblems = (bgp: FabricRecord, bfd: FabricRecord): string[] => {
  const problems: string[] = [];
  if (bgp.timers.bfd !== null) problems.push("the first record has BFD");
  if (bfd.timers.bfd === null) problems.push("the second record has no BFD");
  for (const [name, record] of [["BGP", bgp], ["BFD", bfd]] as const) {
    if (record.tcp.error !== null) problems.push(`${name}: the TCP connection failed with ${record.tcp.error}`);
    const moved = laterAway(record);
    if (moved === null) problems.push(`${name}: a leaf did not move`);
    else if (record.tcp.recovered === null) problems.push(`${name}: TCP did not recover after the move`);
    else if (record.tcp.recovered < moved || record.tcp.recovered > tcpRecoveryLimit(moved)) {
      problems.push(`${name}: TCP recovered ${record.tcp.recovered} ms after the silence, not ${moved} ms to ${round(tcpRecoveryLimit(moved))} ms`);
    }
  }
  const slow = laterAway(bfd);
  const holds = bgp.leaves.map((leaf) => leaf.away).filter((time) => time !== null);
  if (slow === null || holds.length === 0) return problems;
  const first = Math.min(...holds);
  if (slow >= first) problems.push(`BFD moved the later leaf after ${slow} ms, not before the first move of the hold timer at ${first} ms`);
  if (bfd.tcp.recovered !== null && bfd.tcp.recovered >= first) problems.push(`with BFD, TCP recovered after ${bfd.tcp.recovered} ms, not before the first move of the hold timer at ${first} ms`);
  return problems;
};

/** These are the parts of a fabric record that tell if it pins its code and its images. */
export interface FabricPinnable {
  readonly code?: RecordCode | undefined;
  readonly image: FabricImage;
  readonly frr: { readonly image: string };
  readonly stream: { readonly image: string };
}

/**
 * This function gives each problem of the pins of a fabric record. The pins are the commit of the code and the image of
 * the harness with its build record. The FRR image and the image of the stream need a digest. A checkout with changes is
 * also a problem. A record with a problem is not a record.
 */
export const fabricRecordProblems = (record: FabricPinnable): string[] => [
  ...new Set([
    ...commitProblems(record.code?.commit),
    ...(record.code?.dirty === true ? [DIRTY] : []),
    ...imagePinProblems("the image of the harness", record.image.tag, record.image.build),
    ...imagePinProblems("the image of FRRouting", record.frr.image, undefined),
    ...imagePinProblems("the image of the stream", record.stream.image, undefined),
  ]),
];
