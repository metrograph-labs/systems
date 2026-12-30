import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { RunRoute } from "@mark1russell7/harness";
import { DAEMONS, FABRIC_STREAM_IMAGE, FRR_IMAGE, frrConf, harnessImage, host, monitorRoutes, routerImage, sessionsOf } from "@mark1russell7/harness";
import { valueIn } from "@mark1russell7/quantity";
import type { StartedTestContainer } from "testcontainers";
import type { BgpAnnouncer, BgpHop, BgpRecord, BgpRequest, BgpStream, DrainPlan } from "./bgp.ts";
import {
  BGP_CLIENT,
  BGP_CLIENT_NET,
  BGP_FABRIC,
  BGP_LINKS,
  BGP_PORT,
  BGP_RECORD_FORMAT,
  BGP_ROUTER,
  BGP_SERVICE,
  BGP_VIP,
  bgpPod,
  bgpServiceObjects,
  bgpTopology,
  kubeVipBgpObjects,
  metallbBgpObjects,
} from "./bgp.ts";
import type { Counters, HopPacket, PathConnection } from "./bgp-counters.ts";
import { COUNTERS_SCRIPT, HOP_SCRIPT, PACKETS_ABSENT, READER_ENDED, READ_FAILED, countersOf, growthOf, hopPacketOf, hopsOf, pathLack, workerOf } from "./bgp-counters.ts";
import { createCluster } from "./cluster.ts";
import { deletedOf, entriesOf, staleOf } from "./conntrack.ts";
import { KUBE_VIP_IMAGE, VIP_LABEL } from "./kubevip.ts";
import { localPin } from "./lab.ts";
import { METALLB_IMAGES, installMetallb } from "./metallb.ts";
import { nodeNames, scenario } from "./scenario.ts";

/**
 * This file opens the lab of a VIP over BGP (`bgp.ts`), and it does one drain at a time. Each worker of a kind cluster gets
 * a device with a link to the router, from containerlab. The lab needs Docker, containerlab and sudo on a Linux host. Thus it
 * operates only in CI.
 */

/** The client operates for this time in ms before the deletion of the pod. */
const LEAD_MS = 3_000;
/** The client operates for this time in ms after the deletion. The withdraw of the longest preStop sleep is before its end. */
const TAIL_MS = 12_000;
/** The long responses end this time in ms after the deletion. */
const STREAM_TAIL_MS = 10_500;
/** This count is the long responses of a run. A hash puts each one on a worker, and each pod gets some of them. */
const STREAMS = 24;
const READY_MS = 180_000;
/** The client of the check before a run operates for this time in ms. */
const CHECK_MS = 3_000;
/** This count is the new connections in a row that each path needs before a run. */
const IN_A_ROW = 10;
/** The packets of a connection come from the reader of a hop in this time in ms, or the reader is broken. */
const READ_MS = 5_000;
/** The packets of a run are complete after this time in ms with no new packet. */
const QUIET_MS = 500;

/**
 * The client, for Node.js: `HOST PORT MAX_MS STREAMS STREAM_MS`. It opens the long responses first. Then it sends one request
 * on a new connection each 50 ms, with a limit of 1 s for each. Each line has the times on CLOCK_MONOTONIC in ns.
 *
 * Linux sends a lost SYN again after 1 s, thus one lost packet and a path with no end both pass the limit. The client keeps such
 * a request for 2 s more. Its line has the time of the connect and of the answer, and the request stays a failed one.
 *
 * Each line has the source port, which names the connection at each hop. A long response with no end at the end of the client
 * has a line too, with the message `open`. The client ends after its last response, and at the latest 3.5 s after its last request.
 */
export const BGP_CLIENT_SCRIPT: string = String.raw`import { get } from "node:http";
const [host, port, max, streams, length] = process.argv.slice(2);
const now = () => Number(process.hrtime.bigint());
const open = new Set();
let stopped = false;
const call = (ev, path, limit) => {
  const t = now();
  let source = null;
  let pod = null;
  let connected = null;
  let late = false;
  let over = false;
  const end = (ok, message) => {
    if (over) return;
    over = true;
    const at = now();
    process.stdout.write(JSON.stringify({ ev, t, end: at, ok: ok && !late, port: source, pod, message: late ? "timeout" : message, connected, answered: ok ? at : null }) + "\n");
    open.delete(end);
    if (stopped && open.size === 0) process.exit(0);
  };
  open.add(end);
  const request = get({ host, port, path, agent: false }, (response) => {
    pod = response.headers["x-pod"] ?? null;
    response.resume();
    response.on("end", () => end(response.complete, response.complete ? null : "cut"));
    response.on("error", (error) => end(false, error.code ?? error.message));
  });
  request.on("socket", (socket) => { source = socket.localPort ?? null; socket.on("connect", () => { connected = now(); }); });
  request.on("error", (error) => end(false, error.code ?? error.message));
  if (limit === 0) return;
  setTimeout(() => { late = true; }, limit).unref();
  setTimeout(() => { end(false, "timeout"); request.destroy(); }, limit + 2000).unref();
};
for (let at = 0; at < Number(streams); at += 1) call("stream", "/?ms=" + length, 0);
const every = setInterval(() => call("request", "/", 1000), 50);
setTimeout(() => { clearInterval(every); stopped = true; if (open.size === 0) process.exit(0); }, Number(max));
setTimeout(() => { for (const end of open) end(false, "open"); process.exit(0); }, Number(max) + 3500);
`;

interface ClientLine {
  readonly ev: "request" | "stream";
  readonly t: number;
  readonly end: number;
  readonly ok: boolean;
  readonly port?: number | null;
  readonly pod: string | null;
  readonly message: string | null;
  readonly connected: number | null;
  readonly answered: number | null;
}

const clientLines = (text: string): ClientLine[] =>
  text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as ClientLine);

/**
 * This function reads the lines of the client, with each time in ms from the instant `t0` on the monotonic clock in ns. It
 * throws when the client has no line for one of its `count` long responses, because a lost one must not go away in silence.
 */
export const bgpClientLines = (text: string, t0: number, count?: number): { readonly requests: BgpRequest[]; readonly streams: BgpStream[] } => {
  const lines = clientLines(text);
  const got = lines.filter((line) => line.ev === "stream").length;
  if (count !== undefined && got !== count) throw new Error(`the client has a line for ${got} of its ${count} long responses`);
  const ms = (t: number): number => Math.round((t - t0) / 1e5) / 10;
  return {
    requests: lines.filter((line) => line.ev === "request").map(({ t, ok, port, pod, message, connected, answered }) => ({
        t: ms(t),
        ok,
        pod,
        message,
        // the two times tell the cause of a failure, and a record has some hundred good requests
        ...(ok ? {} : { port: port ?? null, connected: connected === null ? null : ms(connected), answered: answered === null ? null : ms(answered) }),
      })),
    streams: lines.filter((line) => line.ev === "stream").map(({ end, ok, port, pod, message }) => ({ end: ms(end), ok, pod, message, ...(ok ? {} : { port: port ?? null }) })),
  };
};

/** This function gives the time of the first change of the route to the VIP after an instant, or null. */
export const withdrawnAt = (routes: ReadonlyArray<Pick<RunRoute, "t" | "prefix">>, after: number): number | null =>
  routes.find((route) => route.t > after && (route.prefix === BGP_VIP || route.prefix === `${BGP_VIP}/32`))?.t ?? null;

/**
 * This function starts the reader of a hop in the network namespace of a container. It gives each packet to a listener. The
 * caller stops the container. A reader that ends or stays quiet before its first line is an error, and it does not stay.
 * The function calls `ended` for a reader that ends later.
 */
const readHop = async (image: string, container: string, place: string, listen: (packet: HopPacket) => void, ended: () => void): Promise<StartedTestContainer> => {
  const { GenericContainer } = await import("testcontainers");
  const { promise: ready, resolve, reject } = Promise.withResolvers<void>();
  // the reader can end before the start of its container is complete
  ready.catch(() => undefined);
  const started = await new GenericContainer(image)
    .withNetworkMode(`container:${container}`)
    .withEntrypoint(["python3", "-u", "-c", HOP_SCRIPT])
    .withLogConsumer((stream) => {
      let rest = "";
      stream.on("data", (chunk: Buffer | string) => {
        const text = (rest + chunk.toString()).split("\n");
        rest = text.pop() ?? "";
        for (const line of text) {
          if (line.trim() === "ready") resolve();
          const packet = hopPacketOf(place, line);
          if (packet !== null) listen(packet);
        }
      });
      stream.on("end", () => {
        reject(new Error(`the reader of ${place} ended before it was ready`));
        ended();
      });
    })
    .start();
  const limit = setTimeout(() => reject(new Error(`the reader of ${place} is not ready after ${READY_MS} ms`)), READY_MS);
  try {
    await ready;
    return started;
  } catch (error) {
    await started.stop({ timeout: 0 }).catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(limit);
  }
};

/** This function gives the longest time in ms between the starts of two requests. A time far above 50 ms tells of a stall of the runner. */
export const stallOf = (requests: ReadonlyArray<Pick<BgpRequest, "t">>): number => {
  const starts = requests.map((request) => request.t).sort((a, b) => a - b);
  return Math.round(Math.max(0, ...starts.slice(1).map((t, at) => t - starts[at]!)) * 10) / 10;
};

/**
 * This function does one sweep of the conntrack table of a worker. It runs a command of `conntrack` through `exec`, and it
 * deletes each flow to the VIP. It gives the count of the stale flows (`staleOf`), and a lack until a read finds no flow.
 */
export const sweepFlows = async (exec: (command: readonly string[]) => Promise<string>, backends: readonly string[]): Promise<{ readonly stale: number; readonly lack: string | null }> => {
  const entries = entriesOf(await exec(["conntrack", "-L", "-p", "tcp"]), BGP_VIP, BGP_PORT);
  const stale = staleOf(entries, backends).length;
  if (entries.length === 0) return { stale, lack: null };
  // the command has the exit code 1 when it deletes no flow, and `deletedOf` throws when its text has no count
  const deleted = deletedOf(await exec(["sh", "-c", `conntrack -D -p tcp -d ${BGP_VIP} --dport ${BGP_PORT} 2>&1 || true`]));
  return { stale, lack: `${entries.length} flows, ${stale} of them to a pod that is gone, and the lab deleted ${deleted}` };
};

/** An open lab of a VIP over BGP. */
export interface BgpLab {
  /** This method sets the policy and starts the two pods. Then it stops the pod of the first worker, and gives the record. */
  run(plan: DrainPlan): Promise<BgpRecord>;
  close(): Promise<void>;
}

/** This function opens the lab: the cluster, the router with its links, and the announcer. */
export const openBgpLab = async (options: { readonly announcer: BgpAnnouncer; readonly code: BgpRecord["code"] }): Promise<BgpLab> => {
  const { announcer, code } = options;
  const setup = scenario(`bgp-${announcer}`, "iptables", 2);
  const [, first, second] = nodeNames(setup);
  const workers: readonly [string, string] = [first!, second!];
  const dir = await mkdtemp(join(tmpdir(), "bgp-"));
  const lab = `bgp-${randomBytes(4).toString("hex")}`;
  const file = join(dir, "lab.clab.yml");
  const node = (name: string): string => `clab-${lab}-${name}`;
  const routes: Array<Omit<RunRoute, "leaf">> = [];
  const cluster = await createCluster(setup, join(dir, "kind"));
  let monitor: Awaited<ReturnType<typeof monitorRoutes>> | undefined;
  const readers: StartedTestContainer[] = [];
  const packets: HopPacket[] = [];
  /** The places whose reader of the packets ended. The packets of such a place are not complete. */
  const dark = new Set<string>();
  const close = async (): Promise<void> => {
    for (const each of [monitor, ...readers]) await each?.stop({ timeout: 0 }).catch(() => undefined);
    await host("sudo", ["containerlab", "destroy", "-t", file, "--cleanup"]).catch(() => undefined);
    await cluster.delete().catch(() => undefined);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  };
  /** This function waits until a question has no lack. A question that throws has a lack. */
  const until = async (what: string, lack: () => Promise<string | null>): Promise<void> => {
    const deadline = Date.now() + READY_MS;
    for (;;) {
      const lacking = await lack().catch((error: unknown) => String(error));
      if (lacking === null) return;
      if (Date.now() > deadline) throw new Error(`${what} is not ready after ${READY_MS} ms: ${lacking}`);
      await sleep(500);
    }
  };
  const kubectl = (...args: string[]): Promise<string> => cluster.kubectl(["-n", BGP_SERVICE, ...args]);

  try {
    const image = await harnessImage();
    const web = await localPin(FABRIC_STREAM_IMAGE);
    await cluster.load(web);
    await writeFile(join(dir, "daemons"), DAEMONS);
    await writeFile(join(dir, `${BGP_ROUTER.name}.conf`), frrConf(BGP_ROUTER, BGP_FABRIC));
    await writeFile(join(dir, "client.mjs"), BGP_CLIENT_SCRIPT);
    await writeFile(file, bgpTopology(lab, dir, { router: FRR_IMAGE, client: web }, workers));
    await host("sudo", ["containerlab", "deploy", "-t", file]);
    for (const [at, worker] of workers.entries()) {
      const link = BGP_LINKS[at]!;
      await cluster.exec(worker, ["sh", "-c", `ip addr add ${link.worker}/24 dev eth1 && ip link set eth1 up && ip route add ${BGP_CLIENT_NET} via ${link.router} dev eth1`]);
    }
    await host("docker", ["exec", node("client"), "sh", "-c", `ip addr add ${BGP_CLIENT}/24 dev eth1 && ip link set eth1 up && ip route add ${BGP_VIP}/32 via 10.90.0.1 dev eth1`]);
    await host("docker", ["cp", join(dir, "client.mjs"), `${node("client")}:/client.mjs`]);
    monitor = await monitorRoutes(image, node(BGP_ROUTER.name), (route) => routes.push(route));
    /** The containers whose network namespaces a connection goes through, by their places. */
    const places: Readonly<Record<string, string>> = { client: node("client"), router: node(BGP_ROUTER.name), "worker-1": workers[0], "worker-2": workers[1] };
    const reader = await routerImage();
    for (const [place, container] of Object.entries(places)) readers.push(await readHop(reader, container, place, (packet) => packets.push(packet), () => dark.add(place)));

    if (announcer === "metallb") {
      const images = { speaker: await localPin(METALLB_IMAGES.speaker), controller: await localPin(METALLB_IMAGES.controller) };
      for (const each of Object.values(images)) await cluster.load(each);
      await installMetallb(cluster, images, workers, BGP_VIP, undefined, metallbBgpObjects(workers));
    } else {
      const local = await localPin(KUBE_VIP_IMAGE);
      await cluster.load(local);
      for (const worker of workers) await cluster.kubectl(["label", "node", worker, `${VIP_LABEL}=1`, "--overwrite"]);
      await cluster.apply(kubeVipBgpObjects(local, workers));
    }

    const pods = ["web-1", "web-2"] as const;
    const ready = async (): Promise<string | null> => {
      const { up } = sessionsOf(await host("docker", ["exec", node(BGP_ROUTER.name), "vtysh", "-c", "show bgp neighbors json"]));
      if (up < 2) return `${up} of 2 BGP sessions are up`;
      const route = await host("docker", ["exec", monitor!.getId(), "ip", "-o", "route", "show", BGP_VIP]);
      if (!BGP_LINKS.every((link) => `${route} `.includes(` dev ${link.device} `))) return `the VIP is not on the two workers: ${route || "no route"}`;
      return null;
    };

    /** This function reads the counters of each place. A place with no answer, for example a pod that is gone, has only `READ_FAILED`. */
    const counters = async (): Promise<Record<string, Counters>> => {
      const read = async (place: string, text: Promise<string>): Promise<[string, Counters]> => [place, await text.then(countersOf, () => ({ [READ_FAILED]: 1 }))];
      return Object.fromEntries(
        await Promise.all([
          ...Object.entries(places).map(([place, container]) => read(place, host("docker", ["exec", container, "sh", "-c", COUNTERS_SCRIPT]))),
          ...pods.map((pod) => read(pod, kubectl("exec", pod, "--", "sh", "-c", COUNTERS_SCRIPT))),
        ]),
      );
    };

    /** This function starts the client, and gives its lines at its end. */
    const client = (max: number, streams: number, length: number): Promise<string> =>
      host("docker", ["exec", node("client"), "node", "/client.mjs", ...[BGP_VIP, BGP_PORT, max, streams, length].map(String)]);

    /**
     * This function deletes the flows to the VIP of each worker, until a read of the conntrack table finds none. It adds the
     * count of the stale flows of each worker, which keep their NAT to a pod that is gone (`staleOf`).
     *
     * A withdraw moves the packets of an open connection to the other worker, thus the first worker does not see its end. Its flow
     * stays in the state `ESTABLISHED` for minutes, also after the end of its pod. A new connection from the same source port
     * then goes to that pod, and no SYN of it gets an answer.
     */
    const forget = (stale: Record<string, number>): Promise<void> =>
      until("a conntrack table with no flow to the VIP", async () => {
        const list = JSON.parse(await kubectl("get", "pods", "-o", "json")) as { items: Array<{ status: { podIP?: string } }> };
        const backends = list.items.map((pod) => `${pod.status.podIP}:${BGP_PORT}`);
        const lacks: string[] = [];
        for (const [at, worker] of workers.entries()) {
          const place = `worker-${at + 1}`;
          const sweep = await sweepFlows((command) => cluster.exec(worker, [...command]), backends);
          stale[place] = Math.max(stale[place] ?? 0, sweep.stale);
          if (sweep.lack !== null) lacks.push(`${place} had ${sweep.lack}`);
        }
        return lacks.length === 0 ? null : lacks.join(", ");
      });

    /** This function gives the connections of one short run of the client, each one with its worker from the packets of the hops. */
    const probe = async (): Promise<PathConnection[]> => {
      const lines = clientLines(await client(CHECK_MS, 0, 0)).sort((a, b) => a.t - b.t);
      const worker = (line: ClientLine): string | null => workerOf(hopsOf(packets, line.port ?? 0, line.t));
      // the packets come through the log of the reader, thus some come after the end of the client
      const deadline = Date.now() + READ_MS;
      for (;;) {
        const unseen = lines.filter((line) => line.ok && worker(line) === null);
        if (unseen.length === 0) break;
        if (Date.now() > deadline) throw new Error(`the readers have no SYN at a worker for ${unseen.length} of ${lines.length} connections, and each of them had an answer${dark.size > 0 ? `. The readers ended at ${[...dark].join(" and ")}` : ""}`);
        await sleep(50);
      }
      return lines.map((line) => ({ worker: worker(line), pod: line.pod, ok: line.ok }));
    };

    return {
      async run(plan) {
        // the check of the paths needs each reader
        if (dark.size > 0) throw new Error(`the readers of the packets ended at ${[...dark].join(" and ")}`);
        await cluster.apply(bgpServiceObjects(plan.policy));
        await kubectl("delete", "pod", "--all", "--wait=true", "--timeout=120s");
        await cluster.apply(pods.map((pod, at) => bgpPod(pod, workers[at]!, web, plan.preStop, plan.hold)));
        await kubectl("wait", "pod", "--all", "--for=condition=Ready", "--timeout=120s");
        await until("the VIP", ready);
        // each rule of kube-proxy is in place before the run
        await sleep(3_000);
        const stale: Record<string, number> = {};
        await forget(stale);
        const connections: PathConnection[] = [];
        packets.length = 0;
        await until("each path", async () => {
          connections.push(...(await probe()));
          return pathLack(connections, plan.policy, IN_A_ROW);
        });
        // the ports of the check have a flow too, and a response that moves to a worker must not find one of them
        await forget(stale);
        const before = await counters();
        packets.length = 0;
        const at = new Date().toISOString();
        const answer = client(LEAD_MS + TAIL_MS, STREAMS, LEAD_MS + STREAM_TAIL_MS);
        // a deletion that fails must not leave the answer with no handler
        answer.catch(() => undefined);
        await sleep(LEAD_MS);
        const t0 = Number(process.hrtime.bigint());
        await kubectl("delete", "pod", pods[0], "--wait=false");
        const lines = await answer;
        const after = await counters();
        // the last packets come through the log of the reader, and a record with only some of them names a wrong hop
        for (const deadline = Date.now() + READ_MS; Date.now() < deadline; ) {
          const count = packets.length;
          await sleep(QUIET_MS);
          if (packets.length === count) break;
        }
        // the record stays, with a mark of each place whose packets are not complete
        for (const place of dark) after[place] = { ...after[place], [READER_ENDED]: 1 };
        const { requests, streams } = bgpClientLines(lines, t0, STREAMS);
        /** The start of each failed connection on the clock of the readers. A source port can have a use before it, in the check. */
        const starts = (ev: ClientLine["ev"]): number[] => clientLines(lines).filter((line) => line.ev === ev).map((line) => line.t);
        const [requestStarts, streamStarts] = [starts("request"), starts("stream")];
        const ms = (t: number): number => Math.round((t - t0) / 1e5) / 10;
        /** This function gives the packets of a failed connection at each hop, from its start in ns. */
        const hops = (port: number | null | undefined, start: number): BgpHop[] => hopsOf(packets, port ?? 0, start).map(({ t, place, device, way, from, to, kind }) => ({ t: ms(t), place, device, way, from, to, kind }));
        const withdrawn = withdrawnAt(routes, t0);
        const evidence = {
          requests: requests.map((request, index) => (request.ok ? request : { ...request, hops: hops(request.port, requestStarts[index]!) })),
          streams: streams.map((stream, index) => (stream.ok ? stream : { ...stream, hops: hops(stream.port, streamStarts[index]!) })),
        };
        // each failed connection sent a SYN, thus one with no packet tells of a late reader, not of a loss
        const unseen = [...evidence.requests, ...evidence.streams].filter((each) => each.hops?.length === 0).length;
        if (unseen > 0) after["client"] = { ...after["client"], [PACKETS_ABSENT]: unseen };
        return {
          format: BGP_RECORD_FORMAT,
          at,
          code,
          announcer,
          policy: plan.policy,
          preStopMs: valueIn(plan.preStop, "ms"),
          holdMs: plan.hold === undefined ? 0 : valueIn(plan.hold, "ms"),
          drained: pods[0],
          withdrawn: withdrawn === null ? null : Math.round((withdrawn - t0) / 1e5) / 10,
          check: { stale, connections: connections.length, lost: connections.filter((connection) => !connection.ok).length },
          stallMs: stallOf(requests),
          counters: growthOf(before, after),
          ...evidence,
        };
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
};
