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
import type { Counters, HopPacket } from "./bgp-counters.ts";
import { COUNTERS_SCRIPT, HOP_SCRIPT, countersOf, growthOf, hopPacketOf, hopsOf } from "./bgp-counters.ts";
import { createCluster } from "./cluster.ts";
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

/**
 * The client, for Node.js: `HOST PORT MAX_MS STREAMS STREAM_MS`. It opens the long responses first. Then it sends one request
 * on a new connection each 50 ms, with a limit of 1 s for each. Each line has the times on CLOCK_MONOTONIC in ns.
 *
 * Linux sends a lost SYN again after 1 s, thus one lost packet and a path with no end both pass the limit. The client keeps such
 * a request for 2 s more. Its line has the time of the connect and of the answer, and the request stays a failed one.
 *
 * Each line has the source port, which names the connection at each hop. A long response with no end at the end of the client
 * has a line too, with the message `open`.
 */
export const BGP_CLIENT_SCRIPT: string = String.raw`import { get } from "node:http";
const [host, port, max, streams, length] = process.argv.slice(2);
const now = () => Number(process.hrtime.bigint());
const open = new Set();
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
setTimeout(() => clearInterval(every), Number(max));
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

/** This function reads the lines of the client, with each time in ms from the instant `t0` on the monotonic clock in ns. */
export const bgpClientLines = (text: string, t0: number): { readonly requests: BgpRequest[]; readonly streams: BgpStream[] } => {
  const lines = text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as ClientLine);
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
 * caller stops the container.
 */
const readHop = async (image: string, container: string, place: string, listen: (packet: HopPacket) => void): Promise<StartedTestContainer> => {
  const { GenericContainer } = await import("testcontainers");
  const { promise: ready, resolve } = Promise.withResolvers<void>();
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
    })
    .start();
  await ready;
  return started;
};

/** This function gives the longest time in ms between the starts of two requests. A time far above 50 ms tells of a stall of the runner. */
export const stallOf = (requests: ReadonlyArray<Pick<BgpRequest, "t">>): number => {
  const starts = requests.map((request) => request.t).sort((a, b) => a - b);
  return Math.round(Math.max(0, ...starts.slice(1).map((t, at) => t - starts[at]!)) * 10) / 10;
};

/** An open lab of a VIP over BGP. */
export interface BgpLab {
  /** This method sets the policy and starts the two pods. Then it stops the pod of the first worker, and gives the record. */
  run(plan: DrainPlan): Promise<BgpRecord>;
  /** This method gives the state of each worker as text: the flows of some source ports, the rules, the neighbors and the logs. */
  state(ports: readonly number[]): Promise<string>;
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
    for (const [place, container] of Object.entries(places)) readers.push(await readHop(reader, container, place, (packet) => packets.push(packet)));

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

    /** This function reads the counters of each place. A pod that is gone has none. */
    const counters = async (): Promise<Record<string, Counters>> => {
      const read = async (place: string, text: Promise<string>): Promise<[string, Counters]> => [place, await text.then(countersOf, () => ({}))];
      return Object.fromEntries(
        await Promise.all([
          ...Object.entries(places).map(([place, container]) => read(place, host("docker", ["exec", container, "sh", "-c", COUNTERS_SCRIPT]))),
          ...pods.map((pod) => read(pod, kubectl("exec", pod, "--", "sh", "-c", COUNTERS_SCRIPT))),
        ]),
      );
    };

    return {
      async state(ports) {
        const parts: string[] = [];
        const add = async (name: string, text: Promise<string>): Promise<void> => void parts.push(`== ${name}\n${(await text.catch(String)).trim()}`);
        const some = ports.map((port) => `port=${port} `).join("\\|");
        for (const [at, worker] of workers.entries()) {
          const place = `worker-${at + 1}`;
          await add(`${place}: the flows`, cluster.exec(worker, ["sh", "-c", `conntrack -L -p tcp 2>/dev/null | grep "${some}"`]));
          await add(`${place}: the neighbors`, cluster.exec(worker, ["ip", "-s", "neigh"]));
          await add(`${place}: the routes`, cluster.exec(worker, ["sh", "-c", "ip route; ip rule; sysctl -a 2>/dev/null | grep rp_filter"]));
          await add(`${place}: the rules`, cluster.exec(worker, ["sh", "-c", "nft -s list ruleset 2>/dev/null | head -400"]));
        }
        for (const label of ["k8s-app=kindnet", "k8s-app=kube-proxy"]) await add(`the logs of ${label}`, cluster.kubectl(["-n", "kube-system", "logs", "-l", label, "--prefix", "--tail=40"]));
        await add("the endpoints", kubectl("get", "endpointslices,pods", "-o", "wide"));
        return parts.join("\n");
      },
      async run(plan) {
        await cluster.apply(bgpServiceObjects(plan.policy));
        await kubectl("delete", "pod", "--all", "--wait=true", "--timeout=120s");
        await cluster.apply(pods.map((pod, at) => bgpPod(pod, workers[at]!, web, plan.preStop, plan.hold)));
        await kubectl("wait", "pod", "--all", "--for=condition=Ready", "--timeout=120s");
        await until("the VIP", ready);
        // each rule of kube-proxy is in place before the run
        await sleep(3_000);
        const before = await counters();
        packets.length = 0;
        const at = new Date().toISOString();
        const args = [BGP_VIP, BGP_PORT, LEAD_MS + TAIL_MS, STREAMS, LEAD_MS + STREAM_TAIL_MS].map(String);
        const answer = host("docker", ["exec", node("client"), "node", "/client.mjs", ...args]);
        // a deletion that fails must not leave the answer with no handler
        answer.catch(() => undefined);
        await sleep(LEAD_MS);
        const t0 = Number(process.hrtime.bigint());
        await kubectl("delete", "pod", pods[0], "--wait=false");
        const lines = await answer;
        const after = await counters();
        const { requests, streams } = bgpClientLines(lines, t0);
        const ms = (t: number): number => Math.round((t - t0) / 1e5) / 10;
        /** This function gives the packets of a failed connection at each hop. The port has no second use in one run. */
        const hops = (port: number | null | undefined): BgpHop[] => hopsOf(packets, port ?? 0, 0).map(({ t, place, device, way, from, to, kind }) => ({ t: ms(t), place, device, way, from, to, kind }));
        const withdrawn = withdrawnAt(routes, t0);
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
          stallMs: stallOf(requests),
          counters: growthOf(before, after),
          requests: requests.map((request) => (request.ok ? request : { ...request, hops: hops(request.port) })),
          streams: streams.map((stream) => (stream.ok ? stream : { ...stream, hops: hops(stream.port) })),
        };
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
};
