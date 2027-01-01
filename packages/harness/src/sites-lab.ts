import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { freemem, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { StartedTestContainer } from "testcontainers";
import type { EtcdCluster, Kafka, RunRoute, Shipped } from "./cell.ts";
import { etcdCommand, etcdViewOf, quoteLongIntegers, type StatusRow } from "./etcd.ts";
import { FABRIC_STREAM_IMAGE, type FabricImage, type FabricStamp } from "./fabric-tier.ts";
import { DAEMONS, FRR_IMAGE, containerlabVersion, frrConf, host, monitorRoutes, sessionsOf } from "./fabric.ts";
import { SHIPPED_CLIENTS, buildRecordOf, harnessImage, imageOf, kafkaClientImage, pgClientImage, shippedSource } from "./image.ts";
import { CLASS_PATH, CLIENT_HEAP, brokerEnv, controllerEnv, kafkaViewOf, type PartitionView } from "./kafka.ts";
import { STOP, containers, output } from "./lab.ts";
import type { RecordCode } from "./pins.ts";
import {
  CONTROLLER_ADDRESS,
  DETOUR_DEVICE,
  DIRECT_DEVICE,
  SITES,
  SITES_FABRIC,
  SITES_RECORD_FORMAT,
  SITE_ADDRESS,
  SITE_LINKS,
  SITE_ROUTERS,
  WRITE_GAP_MS,
  siteDelays,
  sitesTopology,
  streamOf,
  type ReplicaSite,
  type Site,
  type SitesFault,
  type SitesRecord,
  type StoreStream,
} from "./sites.ts";
import { STANDBY_READY, psql, standbyCommand } from "./standby.ts";
import { substrateHere, type Substrate } from "./substrate.ts";

/**
 * This file opens the lab of three sites (`sites.ts`) under containerlab, and it does one run. The stores of a site share the
 * network namespace of the host of that site, thus each of their packets goes through its router. The clients are in site `a`.
 * The stores operate at the same time, thus one fault gives one record of each rule. The lab needs Docker, containerlab and
 * sudo on a Linux host. Thus it operates only in CI, in the workflow `fabric.yml`.
 */

/** The stores of the lab, each pinned by the digest of its index. */
export const SITES_IMAGES: Readonly<Record<"frr" | "node" | "valkey" | "kafka" | "postgres", string>> = {
  frr: FRR_IMAGE,
  node: FABRIC_STREAM_IMAGE,
  valkey: "valkey/valkey:9.1@sha256:418652cfb58ef879d4978c33553735d7147016032d5aefaa14c828e611eb9dfd",
  kafka: "apache/kafka:4.3.2@sha256:852a0d49fc4e656b022e7f23785411802c9a088c78a7c5e39f33969de9c227a7",
  postgres: "postgres:17.11@sha256:2d2b8998d31037bf721cfdf764d76ba74171b4fab3431b7f72c27c56ddbdf9e3",
};

const VALKEY_PORT = 6379;
/** Each rule of PostgreSQL has a cluster of its own, because one server has one list of synchronous standbys. */
const POSTGRES: ReadonlyArray<{ readonly stream: StoreStream; readonly port: number; readonly standbys: string }> = [
  { stream: "postgres-first-b", port: 5432, standbys: "FIRST 1 (b)" },
  { stream: "postgres-any-1", port: 5433, standbys: "ANY 1 (b, c)" },
];
const TOPIC = "sites";

/** An election needs 5 s with no heartbeat, which is longer than the wait of TCP in a run. Thus the leader stays in site `a`. */
const ETCD: EtcdCluster = {
  image: shippedSource("etcd"),
  members: SITES.map((site) => SITE_ADDRESS[site]),
  port: 2379,
  peerPort: 2380,
  args: ["--heartbeat-interval=100", "--election-timeout=5000"],
  programs: { server: "etcd" },
};

/** The controller is in site `c`, thus the failed link cuts no broker from it. */
const KAFKA: Kafka = {
  image: SITES_IMAGES.kafka,
  brokers: SITES.map((site) => SITE_ADDRESS[site]),
  controller: CONTROLLER_ADDRESS,
  port: 9092,
  controllerPort: 9093,
  clusterId: "c2l0ZXMtb2Yta2Fma2EtMQ",
  heap: "-Xms256m -Xmx512m",
  settings: { "auto.leader.rebalance.enable": "false" },
  ready: "Kafka Server started",
  minInsync: 2,
  writers: 1,
};

/** The streams operate for this time in ms before the fault. It holds the start of a JVM. */
const LEAD_MS = 7_000;
/** The fault holds for this time in ms, and the streams end with it. */
const HOLD_MS = 12_000;
/** The second echo starts this time in ms after the fault: BFD moved the routes. */
const ECHO_MS = 5_000;
/** The lab gets this time in ms to be ready before a run. */
const READY_MS = 120_000;
const POLL_MS = 500;

/**
 * The client of etcd and of Valkey: `store HOST PORT GAP_MS MAX_MS [COUNT]`. It has one write at a time, and it waits the gap
 * after each reply. etcd gets each put through its JSON gateway. Valkey gets a `SET` and a `WAIT COUNT` in one packet. The
 * lines are the lines of the other clients of the harness, on CLOCK_MONOTONIC.
 */
export const SITES_CLIENT_SCRIPT: string = String.raw`import { connect } from "node:net";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
const [store, host, port, gap, max, count] = process.argv.slice(2);
const emit = (ev, fields = {}) => process.stdout.write(JSON.stringify({ ev, t: Number(process.hrtime.bigint()), ...fields }) + "\n");
setTimeout(() => { emit("done"); process.exit(0); }, Number(max));
const base64 = (text) => Buffer.from(text).toString("base64");
const etcd = async (n) => {
  const reply = await fetch("http://" + host + ":" + port + "/v3/kv/put", { method: "POST", body: JSON.stringify({ key: base64("sites"), value: base64(String(n)) }) });
  const text = await reply.text();
  if (!reply.ok) throw new Error(text);
};
let socket;
const valkey = async (n) => {
  if (socket === undefined) {
    socket = connect({ host, port: Number(port), noDelay: true });
    await once(socket, "connect");
  }
  socket.write("SET sites " + n + "\r\nWAIT " + count + " 0\r\n");
  for (let text = ""; ; ) {
    const [chunk] = await once(socket, "data");
    text += chunk.toString();
    const found = /^\+OK\r\n:(\d+)\r\n$/.exec(text);
    if (found !== null && Number(found[1]) >= Number(count)) return;
    if (found !== null || !"+OK\r\n:".startsWith(text.slice(0, 6))) throw new Error(text);
  }
};
const write = store === "etcd" ? etcd : valkey;
for (let n = 1; ; n += 1) {
  emit("sent", { n });
  try {
    await write(n);
    emit("ack", { n });
  } catch (error) {
    emit("fail", { n, message: String(error) });
  }
  await sleep(Number(gap));
}
`;

/** This function reads the average round trip in ms of the output of `ping`, from iputils or from BusyBox. */
export const echoTrip = (text: string): number => {
  const found = /= [\d.]+\/([\d.]+)\//.exec(text);
  if (found === null) throw new Error(`the echo has no round trip: ${text.trim().slice(-200)}`);
  return Number(found[1]);
};

/** This function reads the count of the replies from the output of `ping`. An output with no count is an error of the probe, not a silence. */
export const echoReplies = (text: string): number => {
  const found = /transmitted, (\d+) (?:packets )?received/.exec(text);
  if (found === null) throw new Error(`the echo has no count of replies: ${text.trim().slice(-200)}`);
  return Number(found[1]);
};

/** This function gives the drops on a device from the output of `iptables-save -c`: each packet of the rules that drop all of it. */
export const linkDrops = (text: string, device: string = DIRECT_DEVICE): number =>
  [...text.matchAll(/^\[(\d+):\d+\] -A (?:INPUT|OUTPUT|FORWARD) -[io] (\S+) -j DROP$/gm)].filter((each) => each[2] === device).reduce((sum, each) => sum + Number(each[1]), 0);

/** This function gives the time of the first route of a router through `c` to its far site, after an instant, or null. */
export const detourAt = (routes: readonly RunRoute[], site: "a" | "b", after: number): number | null =>
  routes.find((route) => route.leaf === site && route.prefix === SITE_ROUTERS[site].remote && route.t > after && !route.deleted && route.dev === DETOUR_DEVICE)?.t ?? null;

/** This function gives the input of `iptables-restore` that puts or removes some rules in one commit. Each rule drops its packets. */
const dropRules = (action: "fail" | "heal", rules: readonly string[]): string =>
  ["*filter", ...rules.map((rule) => `${action === "fail" ? "-I" : "-D"} ${rule} -j DROP`), "COMMIT", ""].join("\n");

const forwardOf = (device: string): readonly string[] => [`FORWARD -i ${device}`, `FORWARD -o ${device}`];

/** This text is the input of `iptables-restore` that drops each packet of the direct link at the router of `a`, in one commit. */
export const failedLink = (action: "fail" | "heal"): string => dropRules(action, [`INPUT -i ${DIRECT_DEVICE}`, `OUTPUT -o ${DIRECT_DEVICE}`, ...forwardOf(DIRECT_DEVICE)]);

/**
 * This text is the input of `iptables-restore` that cuts site `a` from the two other sites, in one commit. The router of `a`
 * drops each packet that it forwards, on the direct link and on the link to `c`. It keeps its own packets, thus BGP and BFD see
 * no fault and each route stays. The heal of the partition is then one instant, with no wait for a route.
 */
export const cutSite = (action: "fail" | "heal"): string => dropRules(action, [DIRECT_DEVICE, DETOUR_DEVICE].flatMap(forwardOf));

/** This function gives an image that the harness ships, with its build record. */
export const shippedImage = (name: Shipped, tag: string): FabricImage => {
  const build = buildRecordOf(shippedSource(name));
  return { tag, ...(build === undefined ? {} : { build }) };
};

/** This function gives the rules of a router to `iptables-restore`, in its sidecar. */
export const restoreRules = (sidecar: StartedTestContainer, rules: string): Promise<string> =>
  output(sidecar, ["sh", "-c", `printf '%s' "$1" | iptables-restore --noflush`, "sh", rules]);

/** This function waits until a question has no lack. A question that throws has a lack. */
export const until = async (what: string, lack: () => Promise<string | null>): Promise<void> => {
  const deadline = Date.now() + READY_MS;
  for (;;) {
    const lacking = await lack().catch((error: unknown) => String(error));
    if (lacking === null) return;
    if (Date.now() > deadline) throw new Error(`${what} is not ready after ${READY_MS} ms: ${lacking}`);
    await sleep(POLL_MS);
  }
};

/** The network of the three sites, with no store: the routers with their delays, and one host for each site. */
export interface SitesNetwork {
  readonly containerlab: string;
  /** The sidecar of each router, with the tools of the harness and the right to change the network of that router. */
  readonly sidecars: Readonly<Record<Site, StartedTestContainer>>;
  /** Each change of a route in the routers of `a` and `b`, from the start of the network. */
  readonly routes: readonly RunRoute[];
  /** This method gives the name of the container of a site or of a router. */
  node(part: string): string;
  /** This method keeps a container, and `close` stops it. */
  keep(starting: Promise<StartedTestContainer>): Promise<StartedTestContainer>;
  vtysh(site: Site, ...commands: string[]): Promise<string>;
  /** This method gives what the routes lack: each session, and the direct route in the routers of `a` and `b`. */
  routesLack(): Promise<string | null>;
  /** This method gives the round trip in ms of an echo from site `a`. */
  echo(site: ReplicaSite): Promise<number>;
  close(): Promise<void>;
}

/** This function opens the network of the three sites, and waits until each route is direct. `image` is the image of the harness. */
export const openSitesNetwork = async (prefix: string, image: string): Promise<SitesNetwork> => {
  const { GenericContainer } = await containers();
  const name = `${prefix}-${randomBytes(4).toString("hex")}`;
  const dir = await mkdtemp(join(tmpdir(), `${prefix}-`));
  const file = join(dir, "lab.clab.yml");
  const node = (part: string): string => `clab-${name}-${part}`;
  const opened: StartedTestContainer[] = [];
  const routes: RunRoute[] = [];
  const close = async (): Promise<void> => {
    for (const container of opened.reverse()) await container.stop(STOP).catch(() => undefined);
    await host("sudo", ["containerlab", "destroy", "-t", file, "--cleanup"]).catch(() => undefined);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  };
  const keep = async (starting: Promise<StartedTestContainer>): Promise<StartedTestContainer> => {
    const container = await starting;
    opened.push(container);
    return container;
  };
  const vtysh = (site: Site, ...commands: string[]): Promise<string> => host("docker", ["exec", node(SITE_ROUTERS[site].name), "vtysh", ...commands.flatMap((command) => ["-c", command])]);

  try {
    await writeFile(join(dir, "daemons"), DAEMONS);
    for (const site of SITES) await writeFile(join(dir, `${SITE_ROUTERS[site].name}.conf`), frrConf(SITE_ROUTERS[site], SITES_FABRIC));
    await writeFile(file, sitesTopology(name, dir, { router: FRR_IMAGE, host: image }));
    await host("sudo", ["containerlab", "deploy", "-t", file]);
    const containerlab = await containerlabVersion();
    for (const site of SITES) {
      const addresses = [SITE_ADDRESS[site], ...(site === "c" ? [CONTROLLER_ADDRESS] : [])];
      const router = SITE_ROUTERS[site].interfaces["eth3"]!.split("/")[0]!;
      const lines = [...addresses.map((address) => `ip addr add ${address}/24 dev eth1`), "ip link set eth1 up", `ip route add 10.80.0.0/16 via ${router} dev eth1`];
      await host("docker", ["exec", node(site), "sh", "-c", ["set -e", ...lines].join("\n")]);
    }
    const sidecars = {} as Record<Site, StartedTestContainer>;
    for (const site of SITES) {
      const router = node(SITE_ROUTERS[site].name);
      sidecars[site] = await keep(new GenericContainer(image).withNetworkMode(`container:${router}`).withAddedCapabilities("NET_ADMIN", "NET_RAW").start());
      for (const [device, delay] of Object.entries(siteDelays(site))) await output(sidecars[site], ["/opt/harness/inject", "netem", device, "delay", `${delay}ms`]);
      if (site !== "c") await keep(monitorRoutes(image, router, (route) => routes.push({ ...route, leaf: site })));
    }

    /** This function gives what the routes lack: each session, and the direct route in the routers of `a` and `b`. */
    const routesLack = async (): Promise<string | null> => {
      for (const site of SITES) {
        const { up } = sessionsOf(await vtysh(site, "show bgp neighbors json"));
        if (up < 2) return `${up} of 2 BGP sessions of ${site} are up`;
        const peers = JSON.parse(await vtysh(site, "show bfd peers json")) as Array<{ status?: string }>;
        if (peers.filter((peer) => peer.status === "up").length < 2) return `a BFD peer of ${site} is not up`;
        const { remote } = SITE_ROUTERS[site];
        if (remote === undefined) continue;
        const route = `${await output(sidecars[site], ["ip", "-o", "route", "show", remote])} `;
        if (!route.includes(` dev ${DIRECT_DEVICE} `)) return `the route of ${site} is not direct: ${route}`;
      }
      return null;
    };
    await until("the network of the sites", routesLack);
    const echo = async (site: ReplicaSite): Promise<number> => echoTrip(await host("docker", ["exec", node("a"), "ping", "-c", "5", SITE_ADDRESS[site]]));
    return { containerlab, sidecars, routes, node, keep, vtysh, routesLack, echo, close };
  } catch (error) {
    await close();
    throw error;
  }
};

/** An open lab of three sites. */
export interface SitesLab {
  /** This method waits until each route is direct, each store has its replicas, and each leader is in site `a`. */
  ready(): Promise<void>;
  /** This method does one run, and gives its record. It ends the fault before it gives the record. */
  run(fault: SitesFault): Promise<SitesRecord>;
  close(): Promise<void>;
}

/** This function opens the lab: the routers with their delays, then the stores with their replicas, then the clients. */
export const openSitesLab = async (options: { readonly code: RecordCode }): Promise<SitesLab> => {
  const image = await harnessImage();
  const built = {
    etcd: await imageOf(ETCD.image),
    "pg-client": await pgClientImage(),
    "kafka-client": await kafkaClientImage(),
  };
  const images: Record<string, FabricImage> = {
    harness: shippedImage("harness", image),
    etcd: shippedImage("etcd", built.etcd),
    "pg-client": shippedImage("pg", built["pg-client"]),
    "kafka-client": shippedImage("kafka", built["kafka-client"]),
    ...Object.fromEntries(Object.entries(SITES_IMAGES).map(([name, tag]) => [name, { tag }])),
  };
  const { GenericContainer, Wait } = await containers();
  const substrate: Substrate = substrateHere("E3");
  const { containerlab, sidecars, routes, node, keep, vtysh, routesLack, echo, close } = await openSitesNetwork("sites", image);
  /** This function gives a container of an image in the network namespace of a site. */
  const inSite = (site: Site, from: string) => new GenericContainer(from).withNetworkMode(`container:${node(site)}`).withStartupTimeout(180_000);
  const now = (): number => Number(process.hrtime.bigint());

  try {
    // the leader of each store starts first, in site a, and each replica copies it over the routes
    const etcd: StartedTestContainer[] = [];
    for (const site of SITES) etcd.push(await keep(inSite(site, built.etcd).withCommand(["sh", "-c", etcdCommand(ETCD, SITE_ADDRESS[site])]).start()));
    const valkeys: StartedTestContainer[] = [];
    for (const site of SITES) {
      const command = ["valkey-server", "--port", String(VALKEY_PORT), "--protected-mode", "no", "--save", "", "--appendonly", "no", "--repl-diskless-sync-delay", "0"];
      if (site !== "a") command.push("--replicaof", `${SITE_ADDRESS.a} ${VALKEY_PORT}`);
      valkeys.push(await keep(inSite(site, SITES_IMAGES.valkey).withCommand(command).withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/)).start()));
    }
    const primaries = new Map<StoreStream, StartedTestContainer>();
    for (const { stream, port, standbys } of POSTGRES) {
      const environment = { POSTGRES_HOST_AUTH_METHOD: "trust", PGPORT: String(port) };
      // the image starts a server for its setup first, thus the second line is the server that stays
      const primary = await keep(
        inSite("a", SITES_IMAGES.postgres).withEnvironment(environment).withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2)).start(),
      );
      primaries.set(stream, primary);
      await output(primary, ["sh", "-c", 'echo "host replication all all trust" >> "$PGDATA/pg_hba.conf"']);
      await output(primary, psql("SELECT pg_reload_conf()"));
      await output(primary, psql("CREATE TABLE writes (n integer)"));
      for (const site of ["b", "c"] as const) {
        // libpq reads the port and the name of the standby from the environment
        await keep(
          inSite(site, SITES_IMAGES.postgres)
            .withEnvironment({ ...environment, PGAPPNAME: site })
            .withCommand(standbyCommand(SITE_ADDRESS.a))
            .withWaitStrategy(Wait.forLogMessage(new RegExp(STANDBY_READY)))
            .start(),
        );
      }
      await output(primary, psql(`ALTER SYSTEM SET synchronous_standby_names = '${standbys}'`));
      await output(primary, psql("SELECT pg_reload_conf()"));
    }
    const kafkaNode = (site: Site, environment: Record<string, string>): Promise<StartedTestContainer> =>
      keep(inSite(site, KAFKA.image).withEnvironment(environment).withWaitStrategy(Wait.forLogMessage(KAFKA.ready)).start());
    await kafkaNode("c", controllerEnv(KAFKA));
    for (const site of SITES) await kafkaNode(site, brokerEnv(KAFKA, SITE_ADDRESS[site]));

    // the clients are in site a, and each stream is one program in them
    const idle = ["sh", "-c", "while :; do sleep 3600; done"];
    const clients = {
      node: await keep(inSite("a", FABRIC_STREAM_IMAGE).withCopyContentToContainer([{ content: SITES_CLIENT_SCRIPT, target: "/opt/sites/client.mjs" }]).withCommand(idle).start()),
      pg: await keep(inSite("a", built["pg-client"]).withCommand(idle).start()),
      kafka: await keep(inSite("a", built["kafka-client"]).withCommand(idle).start()),
    };
    const bootstrap = `${SITE_ADDRESS.a}:${KAFKA.port}`;
    const admin = (...argv: string[]): Promise<string> => output(clients.kafka, ["java", CLIENT_HEAP, "-cp", CLASS_PATH, "AdminKafka", bootstrap, ...argv]);
    await until("the topic of Kafka", async () => {
      await admin("create", TOPIC, String(KAFKA.minInsync), "1,2,3");
      return null;
    });

    const endpoints = Object.fromEntries(SITES.map((site) => [site, `http://${SITE_ADDRESS[site]}:${ETCD.port}`]));
    /** This function gives what etcd lacks, and it moves the leadership to site `a`. */
    const etcdLacks = async (): Promise<string | null> => {
      const all = `--endpoints=${Object.values(endpoints).join(",")}`;
      const rows = JSON.parse(quoteLongIntegers(await output(etcd[0]!, ["etcdctl", all, "endpoint", "status", "-w", "json"]))) as StatusRow[];
      const view = etcdViewOf(endpoints, rows);
      if (!view.healthy || view.primary === null) return `etcd: ${view.why}`;
      if (view.primary === "a") return null;
      const target = rows.find((row) => row.Endpoint === endpoints["a"])!.Status.header.member_id;
      await output(etcd[0]!, ["etcdctl", `--endpoints=${endpoints[view.primary]}`, "move-leader", BigInt(target).toString(16)]);
      return `etcd: the leader was in ${view.primary}`;
    };
    const storesLack = async (): Promise<string | null> => {
      const online = (await output(valkeys[0]!, ["valkey-cli", "-p", String(VALKEY_PORT), "info", "replication"])).split("state=online").length - 1;
      if (online < 2) return `Valkey: ${online} of 2 replicas are online`;
      for (const { stream, standbys } of POSTGRES) {
        const states = await output(primaries.get(stream)!, psql("SELECT string_agg(application_name || ' ' || sync_state, ', ' ORDER BY application_name) FROM pg_stat_replication WHERE state = 'streaming'"));
        const wanted = standbys.startsWith("ANY") ? "b quorum, c quorum" : "b sync, c async";
        if (states !== wanted) return `${stream}: the standbys are "${states}", not "${wanted}"`;
      }
      const topic = kafkaViewOf(KAFKA, JSON.parse((await admin("view", TOPIC)).split("\n").at(-1)!) as PartitionView);
      if (!topic.healthy) return `Kafka: ${topic.why}`;
      if (topic.primary !== SITE_ADDRESS.a) return `Kafka: the leader is ${topic.primary}`;
      return etcdLacks();
    };
    const ready = async (): Promise<void> => {
      await until("the network of the sites", routesLack);
      await until("a store of the sites", storesLack);
    };
    await ready();

    const trips = async (): Promise<Record<ReplicaSite, number>> => {
      const [b, c] = await Promise.all([echo("b"), echo("c")]);
      return { b, c };
    };
    const maxMs = LEAD_MS + HOLD_MS;
    const store = (kind: "etcd" | "valkey", port: number, ...rest: string[]): Promise<string> =>
      output(clients.node, ["node", "/opt/sites/client.mjs", kind, SITE_ADDRESS.a, String(port), String(WRITE_GAP_MS), String(maxMs), ...rest]);
    const postgres = (port: number): Promise<string> => {
      const argv = ["--mode", "stream", "--interval-ms", String(WRITE_GAP_MS), "--max-s", String(maxMs / 1_000), "--query", "INSERT INTO writes VALUES ($n)"];
      return output(clients.pg, [...SHIPPED_CLIENTS.pg.command, SITE_ADDRESS.a, String(port), ...argv]);
    };
    const kafka = (): Promise<string> => {
      const argv = ["--topic", TOPIC, "--writers", "1", "--interval-ms", String(WRITE_GAP_MS), "--max-s", String(maxMs / 1_000), "--set", "acks=all", "--set", "linger.ms=0"];
      return output(clients.kafka, ["java", CLIENT_HEAP, "-cp", CLASS_PATH, "ClientKafka", bootstrap, ...argv]);
    };
    /** This function starts the client of each stream, and gives the output of each one at its end. */
    const startStreams = async (): Promise<Record<StoreStream, string>> => {
      const [first, one, two, firstB, any, all] = await Promise.all([
        store("etcd", ETCD.port),
        store("valkey", VALKEY_PORT, "1"),
        store("valkey", VALKEY_PORT, "2"),
        postgres(POSTGRES[0]!.port),
        postgres(POSTGRES[1]!.port),
        kafka(),
      ]);
      return { etcd: first, "valkey-wait-1": one, "valkey-wait-2": two, "postgres-first-b": firstB, "postgres-any-1": any, "kafka-acks-all": all };
    };

    const restore = (action: "fail" | "heal"): Promise<string> => restoreRules(sidecars.a, failedLink(action));
    const session = (state: "shutdown" | "no shutdown"): Promise<string> => {
      const words = `neighbor ${SITE_ROUTERS.a.neighbors[0]!.address} shutdown`;
      return vtysh("a", "configure terminal", `router bgp ${SITE_ROUTERS.a.as}`, state === "shutdown" ? words : `no ${words}`);
    };
    const start = { fail: () => restore("fail"), move: () => session("shutdown"), none: async () => "" };
    const end = { fail: () => restore("heal"), move: () => session("no shutdown"), none: async () => "" };

    return {
      ready,
      async run(fault) {
        await ready();
        const before = await trips();
        const answers = startStreams();
        // a fault that fails must not leave the answers with no handler
        answers.catch(() => undefined);
        await sleep(LEAD_MS);
        const at = new Date().toISOString();
        const t0 = now();
        let after: Record<ReplicaSite, number>;
        let drops: number | null = null;
        let faulted: FabricStamp | null = null;
        let texts: Record<StoreStream, string>;
        let used: number;
        let ended: number;
        try {
          await start[fault]();
          if (fault !== "none") faulted = { t0: 0, t1: (now() - t0) / 1e6 };
          await sleep(ECHO_MS);
          after = await trips();
          used = totalmem() - freemem();
          texts = await answers;
          ended = now();
          if (fault === "fail") drops = linkDrops(await output(sidecars.a, ["iptables-save", "-c", "-t", "filter"]));
        } finally {
          await end[fault]();
        }
        const ms = (t: number | null): number | null => (t === null ? null : Math.round((t - t0) / 1e5) / 10);
        const megabytes = (bytes: number): number => Math.round(bytes / 1024 ** 2);
        return {
          format: SITES_RECORD_FORMAT,
          fault,
          at,
          code: options.code,
          substrate,
          images,
          containerlab,
          links: SITE_LINKS,
          faulted,
          // the end of a fault moves the routes back, and a reader sees only the routes of the fault
          moved: { a: ms(detourAt(routes.filter((route) => route.t < ended), "a", t0)), b: ms(detourAt(routes.filter((route) => route.t < ended), "b", t0)) },
          drops,
          trips: { before, after },
          streams: Object.fromEntries(Object.entries(texts).map(([stream, text]) => [stream, streamOf(text, t0)])) as SitesRecord["streams"],
          end: ms(ended)!,
          memory: { total: megabytes(totalmem()), used: megabytes(used) },
        };
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
};
