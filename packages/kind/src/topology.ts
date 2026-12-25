import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type {
  Agent,
  Client,
  ClientImage,
  clientOf,
  Exec,
  HopParts,
  KernelRecord,
  Lab,
  LabOptions,
  Lines,
  Manifest,
  ManifestHop,
  MiddleboxEvent,
  Probe,
  ProbeEvent,
  ReaderSidecar,
  ResourceOptions,
  ResourceReader,
  RouterHop,
  Target,
  harnessImage,
  routerImage,
  targetImageOf,
  Topology,
} from "@mark1russell7/harness";
import {
  LISTING,
  PUMP,
  buildOf,
  harnessRecord,
  kernelFacts,
  labActs,
  lines,
  lostAtClock,
  readerOver,
  routesOf,
  runTopologyOf,
  stamped,
  substrateHere,
  targetSourceOf,
} from "@mark1russell7/harness";
import { valueIn } from "@mark1russell7/quantity";
import type { Cluster } from "./cluster.ts";
import type { NodeExec, PodContainer } from "./pod-process.ts";
import { cgroupOn, containerOn, netnsOn, pidOn } from "./pod-process.ts";
import { clusterRig } from "./topology-rig.ts";
import { READY_MS, labSpace, podOf } from "./topology-space.ts";

/** This name is the device of a part toward the client. */
export const CLIENT_SIDE = "lnk-c";
/** This name is the device of a part toward the target. */
export const TARGET_SIDE = "lnk-t";
/** This count is the most links of a chain: the third octet of the subnet of a link is its number. */
const MOST_LINKS = 256;
/** This time is the longest wait for a container that joins a pod, in ms. */
const JOIN_MS = 60_000;

/** A follower is one stream of `kubectl` that continues until its stop. */
export interface Follower {
  /** This promise resolves when the program ends. */
  readonly ended: Promise<void>;
  stop(): void;
}

/** The output of a command in a container, also for an exit code that is not 0. */
export interface ExecOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
}

/** These functions of the harness build or name the images of a lab. A test gives its own functions, because each one uses Docker. */
export interface LabImages {
  readonly client: typeof clientOf;
  readonly target: typeof targetImageOf;
  readonly harness: typeof harnessImage;
  readonly router: typeof routerImage;
}

/**
 * A topology rig holds each step of a lab that is outside its own code. These are the API of the cluster, one node
 * of it, and the containers of the harness beside that node. `clusterRig` gives it for a kind cluster.
 */
export interface TopologyRig {
  /** This name is the node of each pod of the lab. */
  readonly node: string;
  readonly images: LabImages;
  /** This method puts an image of the local Docker into the nodes, and gives its name there. */
  load(image: string): Promise<string>;
  /** This method gives the id of an image that `load` gave. */
  imageId(image: string): Promise<string>;
  /** This text names the versions of Docker, kind and Kubernetes, for the manifest. */
  versions(): Promise<string>;
  apply(objects: readonly unknown[]): Promise<void>;
  kubectl(args: readonly string[], input?: string): Promise<string>;
  /**
   * This method starts `kubectl exec` and gives the output and the exit code of the command in the container. It rejects when the
   * command did not start, and after the limit.
   */
  output(args: readonly string[], limitMs: number): Promise<ExecOutput>;
  /** This method starts `kubectl` with a stream. `lines` gets its standard output, and `said` gets its standard error. */
  follow(args: readonly string[], consume: (stream: NodeJS.ReadableStream) => void, said: (text: string) => void): Follower;
  /** This method starts a command on the node. */
  onNode: NodeExec;
  /** This method starts a command in the injector: the image of the harness, with all privileges, in the PID namespace of the node. */
  inject: Exec;
  /** This method starts the prober of the harness on the network namespaces, and gives its records to `consume`. */
  prober(netns: readonly number[], consume: (stream: NodeJS.ReadableStream) => void): Promise<void>;
  /**
   * This method starts one more container of the harness, as the injector is. It starts a command and gives its output to `consume`, or it
   * waits for commands. `cpuset` is the CPUs of the container.
   */
  sidecar(argv: readonly string[] | undefined, consume: (stream: NodeJS.ReadableStream) => void, cpuset?: string): Promise<ReaderSidecar>;
  /** This method stops the injector, the prober and each sidecar. */
  close(): Promise<void>;
}

/** This function gives the address of an end of link `at`. The end on the side of the client is `near`, and the other end is `far`. */
export const linkAddress = (at: number, end: "near" | "far"): string => `198.18.${at}.${end === "near" ? 1 : 2}`;

/** This function gives the network of link `at`. Its range is the range of RFC 2544 for tests, thus no pod and no Service has it. */
export const linkNetwork = (at: number): string => `198.18.${at}.0/30`;

/** This function gives the argv that starts a command in the network namespace of a process of the node. */
export const inNetns = (pid: number, argv: readonly string[]): string[] => ["nsenter", "-t", String(pid), "-n", "--", ...argv];

/**
 * This function gives the commands that join two parts by link `at`, from their PIDs. The link is a veth
 * pair between the two namespaces of the pods, thus no packet of it goes through the node. The far end is up
 * before the near end, and each end has its address before it is up.
 */
export const linkCommands = (at: number, near: number, far: number): string[][] => [
  inNetns(near, ["ip", "link", "add", TARGET_SIDE, "type", "veth", "peer", "name", CLIENT_SIDE, "netns", String(far)]),
  inNetns(near, ["ip", "addr", "add", `${linkAddress(at, "near")}/30`, "dev", TARGET_SIDE]),
  inNetns(far, ["ip", "addr", "add", `${linkAddress(at, "far")}/30`, "dev", CLIENT_SIDE]),
  inNetns(far, ["ip", "link", "set", CLIENT_SIDE, "up"]),
  inNetns(near, ["ip", "link", "set", TARGET_SIDE, "up"]),
];

/**
 * This function gives the problems of a world for a lab in a cluster. A hop is a router, because the lab
 * holds no proxy. A fabric and the limits of a container are parts of the tier of Docker only.
 */
export const kindTopologyProblems = (target: Target, topology?: Topology): string[] => {
  const hops = topology?.hops ?? [];
  const names = new Set(hops.map((hop) => hop.name));
  return [
    ...hops.filter((hop) => hop.kind !== "router").map((hop) => `the hop ${hop.name} is a ${hop.kind}, and a lab in a cluster has routers only`),
    ...(names.size === hops.length ? [] : ["two hops have the same name"]),
    ...(hops.length < MOST_LINKS ? [] : [`${hops.length} hops are more than ${MOST_LINKS - 1}`]),
    ...(topology?.fabric === undefined ? [] : ["a fabric needs the tier of Docker"]),
    ...(target.limits === undefined ? [] : ["the limits of the target need the tier of Docker"]),
  ];
};

/** This name is the volume and the ConfigMap of the files of the target. */
const FILES = "target-files";

/** These are the inputs of the objects of the two ends. The images are the names in the nodes. */
export interface EndsOf {
  readonly namespace: string;
  readonly node: string;
  readonly target: Target;
  readonly targetImage: string;
  readonly clientImage: string;
  /** These capabilities go to the container of the client, for example `NET_RAW`. */
  readonly capabilities?: readonly string[];
}

/** This function gives the objects of the two ends: the client that holds its namespaces, and the target with its files. */
export const endObjects = ({ namespace, node, target, targetImage, clientImage, capabilities }: EndsOf): unknown[] => {
  const files = Object.entries(target.files ?? {});
  const mounts = files.map(([mountPath], at) => ({ name: FILES, mountPath, subPath: `file-${at}` }));
  return [
    ...(files.length === 0
      ? []
      : [{ apiVersion: "v1", kind: "ConfigMap", metadata: { name: FILES, namespace }, data: Object.fromEntries(files.map(([, content], at) => [`file-${at}`, content])) }]),
    podOf(namespace, node, "client", {
      image: clientImage,
      // the client of each run is a process of this container
      command: ["sleep", "infinity"],
      ...(capabilities === undefined ? {} : { securityContext: { capabilities: { add: [...capabilities] } } }),
    }),
    podOf(
      namespace,
      node,
      "target",
      // the command of a target is the command of Docker: the entry point of the image stays
      { image: targetImage, ...(target.command === undefined ? {} : { args: [...target.command] }), ...(files.length === 0 ? {} : { volumeMounts: mounts }) },
      files.length === 0 ? [] : [{ name: FILES, configMap: { name: FILES } }],
    ),
  ];
};

/** This function gives the environment of a router, as its image reads it. */
export const routerEnvironment = (hop: RouterHop): Readonly<Record<string, string>> => ({
  FORM: hop.form,
  IDLE: String(valueIn(hop.idle, "s")),
  PUMP: String(valueIn(hop.pump ?? PUMP, "s")),
  SLOW: String(valueIn(LISTING, "s")),
  LAN: CLIENT_SIDE,
  WAN: TARGET_SIDE,
});

/** This function gives the pod of a router. It is privileged, because a router sets the sysctls of its own namespace. */
export const routerObject = (namespace: string, node: string, pod: string, image: string, hop: RouterHop): unknown =>
  podOf(namespace, node, pod, {
    image,
    env: Object.entries(routerEnvironment(hop)).map(([name, value]) => ({ name, value })),
    securityContext: { privileged: true },
  });

/** This function gives an act that a lab in a cluster cannot do. Its error names the method. */
const refused = (method: string, why: string) => (): Promise<never> => Promise.reject(new Error(`${method} has no meaning in a lab in a cluster: ${why}`));

/** This program starts the client of a run in the container that holds its namespaces, and keeps its PID for a stop. */
const START = 'echo $$ > /tmp/probe.pid; exec "$@"';
/** This program stops the client of a run. */
const KILL = 'kill -9 "$(cat /tmp/probe.pid)"';
/** This program writes its standard input to a file. */
const WRITE = 'mkdir -p "$(dirname "$1")" && cat > "$1"';

/** This function opens the environment of a topology over a rig (`openKindTopology`). */
export const openRigTopology = async (
  rig: TopologyRig,
  target: Target,
  kind: Client | ClientImage = "tcp",
  topology?: Topology,
  setup: ReadonlyArray<readonly string[]> = [],
  options: LabOptions = {},
): Promise<Lab> => {
  const problems = kindTopologyProblems(target, topology);
  const hops = (topology?.hops ?? []).filter((hop): hop is RouterHop => hop.kind === "router");
  const space = labSpace(rig, "topology");
  const { namespace, kubectl, ready } = space;
  const followers: Follower[] = [];
  const close = async (): Promise<void> => {
    for (const follower of followers.splice(0)) follower.stop();
    await space.remove();
    await rig.close();
  };
  try {
    if (problems.length > 0) throw new Error(problems.join("; "));
    const { clientImage, command, clientKind, capabilities, source } = await rig.images.client(kind);
    const targetImage = await rig.images.target(target);
    const harness = await rig.images.harness();
    const images = { target: await rig.load(targetImage), client: await rig.load(clientImage), harness: await rig.load(harness), router: "" };
    if (hops.length > 0) images.router = await rig.load(await rig.images.router());

    /** This function gives the exec of a container of a pod. */
    const execOf =
      (pod: string, container = pod): Exec =>
      async (argv) =>
        (await kubectl(["exec", pod, "-c", container, "--", ...argv])).trim();
    /** This function follows the log of a container, and gives its lines to `seen`. */
    const logOf = (pod: string, container: string, seen: Lines<{ readonly ev: string }>): void => {
      followers.push(rig.follow(["-n", namespace, "logs", "-f", pod, "-c", container], seen.consume, (text) => seen.other.push(text)));
    };

    await space.open();
    await rig.apply(
      endObjects({ namespace, node: rig.node, target, targetImage: images.target, clientImage: images.client, ...(capabilities === undefined ? {} : { capabilities }) }),
    );
    await ready("client", "target");

    // the target serves when its log has the line, as the tier of Docker waits for it
    const serverLines = lines<ProbeEvent>();
    let serves = false;
    let tail = "";
    followers.push(
      rig.follow(
        ["-n", namespace, "logs", "-f", "target"],
        (stream) => {
          if (target.lines === true) serverLines.consume(stream);
          stream.on("data", (chunk: Buffer | string) => {
            if (serves) return;
            const split = (tail + chunk.toString()).split("\n");
            tail = split.at(-1)!;
            serves = split.some((line) => line.includes(target.ready));
          });
        },
        () => undefined,
      ),
    );
    const until = async (what: string, within: number, done: () => boolean | Promise<boolean>): Promise<void> => {
      const started = Date.now();
      while (!(await done())) {
        if (Date.now() - started > within) throw new Error(`${what} in ${within} ms`);
        await sleep(100);
      }
    };
    await until(`the target wrote no line with ${JSON.stringify(target.ready)}`, READY_MS, () => serves);
    const server = execOf("target");
    for (const argv of setup) await server(argv);

    // the routers start before their links, and each one waits for its device toward the target
    const podAt = (element: number): string => (element === 0 ? "client" : element === hops.length + 1 ? "target" : `router-${element}`);
    const middlebox: MiddleboxEvent[] = [];
    const boxes = hops.map((hop, at) => ({ hop, pod: podAt(at + 1), seen: lines<MiddleboxEvent>((line) => middlebox.push({ ...line, hop: hop.name })) }));
    if (boxes.length > 0) {
      await rig.apply(boxes.map(({ hop, pod }) => routerObject(namespace, rig.node, pod, images.router, hop)));
      await ready(...boxes.map(({ pod }) => pod));
    }
    const pids: number[] = [];
    for (let element = 0; element <= hops.length + 1; element += 1) {
      const pod = podAt(element);
      pids.push(await pidOn(rig.onNode, await containerOn(rig.onNode, { namespace, pod, container: pod })));
    }
    for (let at = 0; at <= hops.length; at += 1) for (const argv of linkCommands(at, pids[at]!, pids[at + 1]!)) await rig.inject(argv);
    for (const route of routesOf(hops))
      for (const network of route.networks)
        await rig.inject(inNetns(pids[route.from]!, ["ip", "route", "replace", linkNetwork(network), "via", linkAddress(route.via - 1, "far")]));
    const inside = (element: number): Exec => (argv) => rig.inject(inNetns(pids[element]!, argv));

    const last = hops.length;
    const serverIp = linkAddress(last, "far");
    const clientIp = linkAddress(0, "near");
    const targetPeer = linkAddress(last, "near");
    const sysctls = new Map<string, Record<string, string>>();
    for (const { hop, pod, seen } of boxes) {
      logOf(pod, pod, seen);
      const begun = await seen.until(["mbx-ready"], 60_000, `router ${hop.name}`);
      await seen.until(hop.form === "reset-both" ? ["resetter"] : ["ct-watch"], 30_000, `router ${hop.name}`);
      sysctls.set(hop.name, { "net.netfilter.nf_conntrack_tcp_timeout_established": String(begun["idle"]) });
    }
    const inChain = hops.map((hop, at) => ({
      hop,
      netns: 0,
      ip: { client: linkAddress(at, "far"), target: linkAddress(at + 1, "near") },
      // a router ends no connection: its peer toward the target is the target
      peer: { client: linkAddress(at, "near"), target: `${serverIp}:${target.port}` },
    }));
    const parts: HopParts[] = inChain.map(({ hop, peer }, at) => ({
      name: hop.name,
      kind: hop.kind,
      exec: inside(at + 1),
      peer,
      devices: { client: CLIENT_SIDE, target: TARGET_SIDE },
    }));
    for (const [at, hop] of hops.entries()) {
      if (hop.sysctls === undefined) continue;
      const exec = inside(at + 1);
      await exec(["sysctl", "-q", "-w", ...Object.entries(hop.sysctls).map(([key, value]) => `${key}=${value}`)]);
      for (const key of Object.keys(hop.sysctls)) sysctls.get(hop.name)![key] = await exec(["sysctl", "-n", key]);
    }

    const inodes: number[] = [];
    for (const pid of pids) inodes.push(await netnsOn(rig.onNode, pid));
    for (const [at, hop] of inChain.entries()) hop.netns = inodes[at + 1]!;
    const netns = {
      client: inodes[0]!,
      target: inodes.at(-1)!,
      ...(hops.length === 0 ? {} : { hops: Object.fromEntries(inChain.map((hop) => [hop.hop.name, hop.netns])) }),
    };
    const records = lines<KernelRecord>();
    if (options.prober !== false) {
      await rig.prober([netns.client, netns.target, ...inChain.map((hop) => hop.netns)], records.consume);
      const begun = await records.until(["begin", "fail"], 60_000, "prober");
      if (begun.ev === "fail") throw new Error(`the prober failed: ${String(begun["why"])}`);
    }

    /** This function freezes a container with the freezer of its cgroup, or thaws it. */
    const freezer = async (which: PodContainer, act: "pause" | "resume"): Promise<void> => {
      await rig.onNode(["ctr", "-n", "k8s.io", "tasks", act, await containerOn(rig.onNode, which)]);
    };
    const held = (pod: string): PodContainer => ({ namespace, pod, container: pod });

    /**
     * This function starts a reader of the resources of the container of an element. The reader is in the network namespace of the pod, but
     * not in the cgroup of the container. Thus its own use is not in the readings.
     */
    const readerOf = async (element: number, { period, cpuset }: ResourceOptions = {}): Promise<ResourceReader> => {
      const pid = pids[element]!;
      return readerOver(podAt(element), [await cgroupOn(rig.onNode, pid)], period, async (argv, consume) => {
        const sidecar = await rig.sidecar(argv === undefined ? undefined : inNetns(pid, argv), consume, cpuset);
        return { exec: (command) => sidecar.exec(inNetns(pid, command)), stop: () => sidecar.stop() };
      });
    };

    let agents = 0;
    /** This function adds a container to the pod of the target. It is a debug container of Kubernetes, thus it stays in the record of the pod after its end. */
    const join = async (image: string, argv: readonly string[], pid: boolean): Promise<Agent> => {
      agents += 1;
      const name = `agent-${agents}`;
      const local = await rig.load(image);
      const how = [`--image=${local}`, "--image-pull-policy=Never", `--container=${name}`, "--profile=general", "--arguments-only=true", ...(pid ? ["--target=target"] : [])];
      await kubectl(["debug", "target", ...how, "--", ...argv]);
      await until(`the container ${name} did not start`, JOIN_MS, async () => {
        const pod = JSON.parse(await kubectl(["get", "pod", "target", "-o", "json"])) as {
          status?: { ephemeralContainerStatuses?: ReadonlyArray<{ name: string; state?: { running?: object; terminated?: { reason?: string } } }> };
        };
        const state = pod.status?.ephemeralContainerStatuses?.find((each) => each.name === name)?.state;
        if (state?.terminated !== undefined) throw new Error(`the container ${name} ended at its start: ${state.terminated.reason ?? "no reason"}`);
        return state?.running !== undefined;
      });
      const seen = lines<{ readonly ev: string }>();
      logOf("target", name, seen);
      return {
        lines: seen,
        exec: execOf("target", name),
        stop: async () => {
          const id = await containerOn(rig.onNode, { namespace, pod: "target", container: name }).catch(() => null);
          if (id !== null) await rig.onNode(["crictl", "stop", "--timeout", "0", id]).catch(() => undefined);
        },
      };
    };
    let signaller: Agent | undefined;

    const inClient = execOf("client");
    let running: Probe | null = null;
    const probe: Lab["probe"] = async (args, files = [], cgroup, limits) => {
      if (cgroup !== undefined || limits !== undefined) throw new Error("the cgroup and the limits of a client have no meaning in a lab in a cluster: each client is a process of one container");
      if (running !== null) throw new Error("a lab in a cluster operates one client at a time, thus stop the client of the last run first");
      const events = lines<ProbeEvent>();
      await inClient(["rm", "-f", "/tmp/go", "/tmp/probe.pid"]);
      for (const file of files) await kubectl(["exec", "-i", "client", "-c", "client", "--", "sh", "-c", WRITE, "sh", file.target], file.content);
      const follower = rig.follow(
        ["-n", namespace, "exec", "client", "-c", "client", "--", "sh", "-c", START, "sh", ...command, ...args],
        events.consume,
        (text) => events.other.push(text),
      );
      followers.push(follower);
      let ended = false;
      let frozen = false;
      const readers: ResourceReader[] = [];
      void follower.ended.then(() => {
        ended = true;
      });
      const thaw = async (): Promise<void> => {
        await freezer(held("client"), "resume");
        frozen = false;
      };
      const own: Probe = {
        events: events.seen,
        until: (kinds, within) => events.until(kinds, within, "client"),
        go: () => inClient(["touch", "/tmp/go"]).then(() => undefined),
        async freeze() {
          await freezer(held("client"), "pause");
          frozen = true;
        },
        thaw,
        kill: () => inClient(["sh", "-c", KILL]).then(() => undefined),
        // each client is a process of the one container of the client, thus the reading holds that container
        async resources(more) {
          const reader = await readerOf(0, more);
          readers.push(reader);
          return reader;
        },
        async stop() {
          if (running !== own) return;
          for (const reader of readers.splice(0)) await reader.stop();
          // a frozen container starts no command, thus the thaw comes before the stop
          if (frozen) await thaw().catch(() => undefined);
          // a client that ended has no process to stop
          if (!ended) await inClient(["sh", "-c", KILL]).catch(() => undefined);
          follower.stop();
          running = null;
        },
      };
      running = own;
      return own;
    };

    const acts = labActs({
      target,
      server,
      client: inside(0),
      injector: inside(last + 1),
      targetAdmin: () => Promise.resolve(inside(last + 1)),
      targetIp: serverIp,
      targetPeer,
      devices: { client: TARGET_SIDE, target: CLIENT_SIDE },
      hops: parts,
    });
    const manifest = async (read: Readonly<Record<string, string>>, settings: Readonly<Record<string, string>> = {}, targetSysctls: Readonly<Record<string, string>> = {}): Promise<Manifest> => {
      const packages = async (exec: Exec): Promise<string[]> => (await exec(["apk", "info", "-v"])).split("\n").sort();
      const hopsRead: ManifestHop[] = [];
      for (const { hop, pod } of boxes) {
        const { FORM, IDLE, PUMP: pump, SLOW } = routerEnvironment(hop);
        hopsRead.push({
          name: hop.name,
          kind: hop.kind,
          image: await rig.images.router(),
          id: await rig.imageId(images.router),
          settings: { form: FORM!, idle: IDLE!, pump: pump!, slow: SLOW!, packages: (await packages(execOf(pod))).join(" ") },
          sysctls: sysctls.get(hop.name)!,
        });
      }
      const files = Object.entries(target.files ?? {}).map(([path, content]) => [path, createHash("sha256").update(content).digest("hex")]);
      return {
        ...(await kernelFacts(rig.inject)),
        docker: await rig.versions(),
        substrate: substrateHere("E2"),
        target: {
          image: targetImage,
          ...(target.subject === undefined ? {} : { subject: target.subject, base: target.image }),
          id: await rig.imageId(images.target),
          settings,
          sysctls: targetSysctls,
          ...(files.length === 0 ? {} : { files: Object.fromEntries(files) as Record<string, string> }),
          ...(serverLines.seen[0] === undefined ? {} : { first: serverLines.seen[0] }),
          ...buildOf(targetSourceOf(target)),
        },
        harness: { image: harness, id: await rig.imageId(images.harness), packages: await packages(rig.inject), ...harnessRecord() },
        client: {
          kind: clientKind,
          image: clientImage,
          ...(capabilities === undefined ? {} : { capabilities }),
          ...(source === undefined ? {} : { source, ...buildOf(source) }),
        },
        netns,
        sysctls: read,
        ...(hops.length === 0 ? {} : { hops: hopsRead }),
      };
    };

    return {
      ...acts,
      serverIp,
      targetIp: serverIp,
      targetPort: target.port,
      clientIp,
      netns,
      topology: runTopologyOf(targetPeer, inChain),
      middlebox,
      server: serverLines.seen,
      kernel: records.seen,
      agent: (image, argv, { pid = false } = {}) => join(image, argv, pid),
      sibling: refused("Lab.sibling", "a sibling needs a link of its own, and a topology is a chain"),
      toxic: refused("Lab.toxic", "it needs a hop of Toxiproxy, and each hop is a router"),
      event: refused("Lab.event", "an event goes to a proxy, and each hop is a router"),
      resources: (more) => readerOf(last + 1, more),
      async hostSysctl(settings) {
        // a cell with no setting of the host still calls this method
        if (settings.length > 0) throw new Error("Lab.hostSysctl has no meaning in a lab in a cluster: the host also holds the cluster");
      },
      restoreHost: () => Promise.resolve([]),
      freeze: () => freezer(held("target"), "pause"),
      thaw: () => freezer(held("target"), "resume"),
      async signal(signal, at) {
        if (target.program === undefined) throw new Error(`${target.image} names no server process to signal`);
        // only when a cell asks for it: otherwise no container shares the process namespace of the target
        signaller ??= await join(harness, ["sleep", "infinity"], true);
        const when = at === undefined ? [] : ["--at", String(Math.round(at))];
        return stamped(signaller.exec, ["/opt/harness/inject", "signal", target.program, signal, ...when]);
      },
      probe,
      async settle() {
        return options.prober === false ? 0 : lostAtClock(records.seen);
      },
      manifest,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
};

/**
 * This function opens the environment of `openLab` of the harness in a kind cluster, and gives the same `Lab`.
 * The arguments after the cluster are the arguments of `openLab`. Thus one cell operates on the two tiers with
 * the same code: `runCell(cell, say, { open: (...args) => openKindTopology(cluster, ...args) })`.
 *
 * - The client, the target and each router are one pod, on the last node of the cluster.
 * - Each link is a veth pair between the namespaces of two pods (`linkCommands`). The path of the client has the hops
 *   of the topology only: no bridge of the CNI and no rule of kube-proxy.
 * - The injector of the harness applies each fault in the network namespace of a pod, with its stamps.
 * - The client of each run is a process of the pod of the client.
 *
 * A method with no meaning in a cluster gives an error that names the method. A topology with a proxy or a
 * fabric does not open. The files of the target are read-only, because a ConfigMap holds them.
 */
export const openKindTopology = async (
  cluster: Cluster,
  target: Target,
  kind: Client | ClientImage = "tcp",
  topology?: Topology,
  setup: ReadonlyArray<readonly string[]> = [],
  options: LabOptions = {},
): Promise<Lab> => openRigTopology(await clusterRig(cluster), target, kind, topology, setup, options);
