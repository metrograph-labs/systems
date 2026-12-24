import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { RunRoute } from "@mark1russell7/harness";
import { DAEMONS, FABRIC_STREAM_IMAGE, FRR_IMAGE, frrConf, harnessImage, host, monitorRoutes, sessionsOf } from "@mark1russell7/harness";
import { valueIn } from "@mark1russell7/quantity";
import type { BgpAnnouncer, BgpRecord, BgpRequest, BgpStream, DrainPlan } from "./bgp.ts";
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
 */
export const BGP_CLIENT_SCRIPT: string = String.raw`import { get } from "node:http";
const [host, port, max, streams, length] = process.argv.slice(2);
const now = () => Number(process.hrtime.bigint());
const call = (ev, path, limit) => {
  const t = now();
  let pod = null;
  let connected = null;
  let late = false;
  let over = false;
  const end = (ok, message) => {
    if (over) return;
    over = true;
    const at = now();
    process.stdout.write(JSON.stringify({ ev, t, end: at, ok: ok && !late, pod, message: late ? "timeout" : message, connected, answered: ok ? at : null }) + "\n");
  };
  const request = get({ host, port, path, agent: false }, (response) => {
    pod = response.headers["x-pod"] ?? null;
    response.resume();
    response.on("end", () => end(response.complete, response.complete ? null : "cut"));
    response.on("error", (error) => end(false, error.code ?? error.message));
  });
  request.on("socket", (socket) => socket.on("connect", () => { connected = now(); }));
  request.on("error", (error) => end(false, error.code ?? error.message));
  if (limit === 0) return;
  setTimeout(() => { late = true; }, limit).unref();
  setTimeout(() => { end(false, "timeout"); request.destroy(); }, limit + 2000).unref();
};
for (let at = 0; at < Number(streams); at += 1) call("stream", "/?ms=" + length, 0);
const every = setInterval(() => call("request", "/", 1000), 50);
setTimeout(() => clearInterval(every), Number(max));
setTimeout(() => process.exit(0), Number(max) + 3500);
`;

interface ClientLine {
  readonly ev: "request" | "stream";
  readonly t: number;
  readonly end: number;
  readonly ok: boolean;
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
    requests: lines.filter((line) => line.ev === "request").map(({ t, ok, pod, message, connected, answered }) => ({
        t: ms(t),
        ok,
        pod,
        message,
        // the two times tell the cause of a failure, and a record has some hundred good requests
        ...(ok ? {} : { connected: connected === null ? null : ms(connected), answered: answered === null ? null : ms(answered) }),
      })),
    streams: lines.filter((line) => line.ev === "stream").map(({ end, ok, pod, message }) => ({ end: ms(end), ok, pod, message })),
  };
};

/** This function gives the time of the first change of the route to the VIP after an instant, or null. */
export const withdrawnAt = (routes: ReadonlyArray<Pick<RunRoute, "t" | "prefix">>, after: number): number | null =>
  routes.find((route) => route.t > after && (route.prefix === BGP_VIP || route.prefix === `${BGP_VIP}/32`))?.t ?? null;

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
  const close = async (): Promise<void> => {
    await monitor?.stop({ timeout: 0 }).catch(() => undefined);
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

    return {
      async run(plan) {
        await cluster.apply(bgpServiceObjects(plan.policy));
        await kubectl("delete", "pod", "--all", "--wait=true", "--timeout=120s");
        await cluster.apply(pods.map((pod, at) => bgpPod(pod, workers[at]!, web, plan.preStop, plan.hold)));
        await kubectl("wait", "pod", "--all", "--for=condition=Ready", "--timeout=120s");
        await until("the VIP", ready);
        // each rule of kube-proxy is in place before the run
        await sleep(3_000);
        const at = new Date().toISOString();
        const args = [BGP_VIP, BGP_PORT, LEAD_MS + TAIL_MS, STREAMS, LEAD_MS + STREAM_TAIL_MS].map(String);
        const answer = host("docker", ["exec", node("client"), "node", "/client.mjs", ...args]);
        // a deletion that fails must not leave the answer with no handler
        answer.catch(() => undefined);
        await sleep(LEAD_MS);
        const t0 = Number(process.hrtime.bigint());
        await kubectl("delete", "pod", pods[0], "--wait=false");
        const { requests, streams } = bgpClientLines(await answer, t0);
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
          requests,
          streams,
        };
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
};
