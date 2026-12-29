import { PassThrough } from "node:stream";
import type { Client, ProxyHop, RouterHop, Target, Topology } from "@mark1russell7/harness";
import { quantity } from "@mark1russell7/quantity";
import { describe, expect, it } from "vitest";
import { cgroupOn, containerOn, netnsOn, pidOn } from "./pod-process.ts";
import type { TopologyRig } from "./topology.ts";
import { endObjects, kindTopologyProblems, linkCommands, openRigTopology, proxyObjects, routerObject } from "./topology.ts";

// test-ports: the port is data of the target, and no server starts
const TARGET: Target = { image: "redis:7", port: 6379, ready: "Ready to accept", program: "redis-server", command: ["--port", "6379"], files: { "/etc/a.conf": "a", "/etc/b.conf": "b" } };
const GW: RouterHop = { kind: "router", name: "gw", form: "none", idle: { value: 60, unit: "s" }, sysctls: { "net.ipv4.icmp_ratelimit": "0" } };
const ONE: Topology = { name: "one", hops: [GW] };
const TOX: ProxyHop = {
  kind: "proxy",
  name: "tox",
  image: "toxiproxy:2",
  port: 6380,
  command: ["-config", "/tox.json"],
  environment: { LEVEL: "info" },
  files: { "/tox.json": '{"upstream":"{{next}}"}' },
  ready: "Starting HTTP server",
  api: { port: 8474, proxy: "redis" },
  program: "toxiproxy",
  sysctls: { "net.ipv4.tcp_retries2": "3" },
  settings: { idle: "none" },
};
/** The client reaches the proxy through a router, and a second router is between the proxy and the target. */
const LONG: Topology = { name: "long", hops: [GW, TOX, { ...GW, name: "far" }] };
const PODS = ["client", "router-1", "target", "proxy-2", "router-3"];
const STAMP = '{"t0":5,"t1":9}';

/** This function gives one line of the reader of the resources, for a cgroup and a CPU time. */
const reading = (cgroup: string, usage: number): string =>
  JSON.stringify({ ev: "resources", t: usage, t1: usage + 1, cgroup, files: { "cpu.stat": `usage_usec ${usage}\nuser_usec 1\nsystem_usec 2\n`, "memory.current": "4096\n" }, net: null });

/** This function gives a rig with no cluster: the log of each step, and the stream of each client. */
const fakeRig = (over: { readonly deny?: string; readonly state?: object; readonly noCgroup?: true } = {}) => {
  const log: string[] = [];
  const clients: { readonly stream: PassThrough; end(): void }[] = [];
  const objects: unknown[] = [];
  let agent = 0;
  let closed = 0;
  const pidOfPod = (id: string): number => 100 + PODS.indexOf(id.slice(3));
  const rig: TopologyRig = {
    node: "worker",
    images: {
      client: async () => ({ clientImage: "client:1", command: ["node", "/client.mjs"], clientKind: "tcp" as Client }),
      target: async () => "redis:7",
      harness: async () => "harness:1",
      router: async () => "router:1",
      proxy: async (image) => String(image),
    },
    load: async (image) => `local/${image}`,
    imageId: async (image) => `sha256:${image}`,
    versions: async () => "docker with kind",
    async apply(more) {
      objects.push(...more);
      log.push(`apply ${more.map((each) => (each as { kind: string }).kind).join(" ")}`);
    },
    async kubectl(args, input) {
      const line = args.slice(args[0] === "-n" ? 2 : 0).join(" ");
      if (over.deny !== undefined && line.includes(over.deny)) throw new Error("denied");
      log.push(input === undefined ? line : `${line} < ${input}`);
      if (line.startsWith("debug")) agent += 1;
      if (line.startsWith("get pod")) return JSON.stringify({ status: { ephemeralContainerStatuses: [{ name: `agent-${agent}`, state: over.state ?? { running: {} } }] } });
      return line.includes("/opt/harness/inject") ? STAMP : "";
    },
    output: () => Promise.reject(new Error("no output")),
    follow(args, consume) {
      const stream = new PassThrough();
      consume(stream);
      const line = args.slice(2).join(" ");
      let end = (): void => undefined;
      const ended = new Promise<void>((resolve) => {
        end = resolve;
      });
      if (line === "logs -f target -c target") stream.write("start\n* Ready to ac"), stream.write("cept connections\n");
      else if (line.startsWith("logs -f proxy")) stream.write("Starting HTTP server\n");
      else if (line.startsWith("logs -f router")) stream.write('{"ev":"mbx-ready","t":0,"idle":60}\n{"ev":"ct-watch","t":0}\n');
      else if (line.startsWith("exec client")) clients.push({ stream, end });
      log.push(`follow ${line}`);
      return { ended, stop: () => void log.push(`unfollow ${line.split(" ").slice(0, 3).join(" ")}`) };
    },
    async onNode(argv) {
      const line = argv.join(" ");
      if (line.startsWith("crictl ps")) return `id-${/pod\.name=(\S+)/.exec(line)![1]!}`;
      if (line.startsWith("crictl inspect")) return JSON.stringify({ info: { pid: pidOfPod(argv[2]!) } });
      if (line.startsWith("readlink")) return `net:[4026${/\d+/.exec(line)![0]}]`;
      if (line.startsWith("cat /proc/")) return `0::/kubelet.slice/${/\d+/.exec(line)![0]}.scope\n`;
      log.push(`node: ${line}`);
      return "";
    },
    async inject(argv) {
      log.push(`inject: ${argv.join(" ")}`);
      return argv.includes("/opt/harness/inject") ? STAMP : argv.includes("-n") && argv.includes("sysctl") ? "0" : "x";
    },
    async prober(netns, consume) {
      const stream = new PassThrough();
      consume(stream);
      stream.write('{"ev":"begin"}\n');
      log.push(`prober ${netns.join(" ")}`);
    },
    async sidecar(argv, consume, cpuset) {
      log.push(`sidecar ${argv?.join(" ") ?? "waits"} on ${cpuset ?? "each CPU"}`);
      if (argv !== undefined) {
        const stream = new PassThrough();
        consume(stream);
        stream.write(over.noCgroup === true ? '{"ev":"error","t":1,"what":"no cgroup folder"}\n' : `${reading(argv.at(-1)!, 7)}\n`);
      }
      return {
        async exec(command) {
          log.push(`read ${command.join(" ")}`);
          return reading(command.at(-1)!, 9);
        },
        stop: async () => void log.push("sidecar stops"),
      };
    },
    async close() {
      closed += 1;
    },
  };
  return { rig, log, clients, objects, closedTimes: () => closed };
};

/** This function gives the lines that a step adds to a log. */
const during = async (log: string[], step: () => Promise<unknown>): Promise<string[]> => {
  const from = log.length;
  await step();
  return log.slice(from);
};

describe("the world of a topology in a cluster", () => {
  it("joins two pods by a veth pair, with each address and the far end first", () => {
    expect(linkCommands(1, 7, 8).map((argv) => argv.join(" "))).toEqual([
      "nsenter -t 7 -n -- ip link add lnk-t type veth peer name lnk-c netns 8",
      "nsenter -t 7 -n -- ip addr add 198.18.1.1/30 dev lnk-t",
      "nsenter -t 8 -n -- ip addr add 198.18.1.2/30 dev lnk-c",
      "nsenter -t 8 -n -- ip link set lnk-c up",
      "nsenter -t 7 -n -- ip link set lnk-t up",
    ]);
  });

  it("refuses two hops of one name, a fabric, and the limits of the target", () => {
    expect(kindTopologyProblems(TARGET, ONE)).toEqual([]);
    expect(kindTopologyProblems(TARGET)).toEqual([]);
    expect(kindTopologyProblems(TARGET, LONG)).toEqual([]);
    expect(kindTopologyProblems({ ...TARGET, limits: {} } as Target, { name: "two", hops: [GW, { ...TOX, name: "gw" }], fabric: {} } as unknown as Topology)).toEqual([
      "two hops have the same name",
      "a fabric needs the tier of Docker, or a network of links (openKindNetwork)",
      "the limits of the target need the tier of Docker",
    ]);
    const docker = ["the host parts and the host faults of a topology need the tier of Docker"];
    expect(kindTopologyProblems(TARGET, { ...ONE, host: { clock: true } })).toEqual(docker);
    const time = { value: 1, unit: "s" } as const;
    expect(kindTopologyProblems(TARGET, { ...ONE, faults: [{ fault: { kind: "link-down" }, start: time, end: { ...time, value: 2 } }] })).toEqual(docker);
  });

  it("keeps the entry point of the target, and mounts each file at its path", () => {
    const [files, client, target] = endObjects({ namespace: "n", node: "worker", target: TARGET, targetImage: "t", clientImage: "c", capabilities: ["NET_RAW"] }) as any[];
    expect(files.data).toEqual({ "file-0": "a", "file-1": "b" });
    expect(client.spec.nodeName).toBe("worker");
    expect(client.spec.containers[0]).toMatchObject({ command: ["sleep", "infinity"], securityContext: { capabilities: { add: ["NET_RAW"] } } });
    // test-ports: the port is data of the target, and no server starts
    expect(target.spec.containers[0]).toMatchObject({ image: "t", args: ["--port", "6379"], imagePullPolicy: "Never" });
    expect(target.spec.containers[0].command).toBeUndefined();
    expect(target.spec.containers[0].volumeMounts.map((each: any) => [each.mountPath, each.subPath])).toEqual([
      ["/etc/a.conf", "file-0"],
      ["/etc/b.conf", "file-1"],
    ]);
  });

  it("gives a router its form, and its two devices by side", () => {
    const pod = routerObject("n", "worker", "router-1", "r", GW) as any;
    const env = Object.fromEntries(pod.spec.containers[0].env.map((each: any) => [each.name, each.value]));
    expect(env).toMatchObject({ FORM: "none", IDLE: "60", LAN: "lnk-c", WAN: "lnk-t" });
    expect(pod.spec.containers[0].securityContext).toEqual({ privileged: true });
  });

  it("gives a proxy the address of its next hop, and a container before it that waits for the links", () => {
    const [files, pod] = proxyObjects("n", "worker", "proxy-2", { proxy: "p", harness: "h" }, TOX, "198.18.3.2:6379") as any[];
    expect(files.data).toEqual({ "file-0": '{"upstream":"198.18.3.2:6379"}' });
    const [links, proxy] = pod.spec.containers;
    expect(links).toMatchObject({ name: "links", image: "h", command: ["sleep", "infinity"] });
    expect(links.lifecycle.postStart.exec.command[2]).toBe("until [ -e /tmp/linked ]; do sleep 0.1; done");
    expect(proxy).toMatchObject({ name: "proxy-2", image: "p", args: ["-config", "/tox.json"], env: [{ name: "LEVEL", value: "info" }], volumeMounts: [{ mountPath: "/tox.json", subPath: "file-0" }] });
    expect(proxy.command).toBeUndefined();
    expect(pod.spec.volumes).toEqual([{ name: "proxy-2-files", configMap: { name: "proxy-2-files" } }]);
    const bare: ProxyHop = { kind: "proxy", name: "bare", image: "p", port: 1 };
    const only = proxyObjects("n", "worker", "proxy-1", { proxy: "p", harness: "h" }, bare, "x:1") as any[];
    expect(only).toHaveLength(1);
    expect(only[0].spec.containers[1]).toEqual({ name: "proxy-1", image: "p", imagePullPolicy: "Never" });
  });
});

describe("a process of a pod", () => {
  it("needs one running container, a PID and a network namespace", async () => {
    const one = { namespace: "n", pod: "p", container: "c" };
    expect(await containerOn(async () => "abc\n", one)).toBe("abc");
    await expect(containerOn(async () => "", one)).rejects.toThrow("n/p/c has 0 running containers");
    await expect(pidOn(async () => '{"info":{}}', "abc")).rejects.toThrow("no PID for the container abc");
    expect(await netnsOn(async () => "net:[42]\n", 7)).toBe(42);
    await expect(netnsOn(async () => "mnt:[42]", 7)).rejects.toThrow("not a network namespace");
    // the folder is in the view of the node, because each container has its own view of the cgroups
    expect(await cgroupOn(async () => "0::/kubelet.slice/a.scope\n", 7)).toBe("/proc/1/root/sys/fs/cgroup/kubelet.slice/a.scope");
    await expect(cgroupOn(async () => "4:memory:/kubelet\n", 7)).rejects.toThrow("the process 7 has no cgroup of version 2");
  });
});

describe("the lab of a topology in a cluster", () => {
  it("makes the links and the routes, and gives the addresses of the chain", async () => {
    const { rig, log } = fakeRig();
    const lab = await openRigTopology(rig, TARGET, "tcp", ONE, [["redis-cli", "PING"]]);
    expect(lab).toMatchObject({ serverIp: "198.18.1.2", targetIp: "198.18.1.2", clientIp: "198.18.0.1", targetPort: 6379 });
    expect(lab.netns).toEqual({ client: 4026100, target: 4026102, hops: { gw: 4026101 } });
    expect(lab.middlebox.map((each) => each["hop"])).toEqual(["gw", "gw"]);
    // the setup of the target comes before the router, and each link before the line of the router
    const at = (part: string): number => log.findIndex((line) => line.includes(part));
    expect(at("redis-cli PING")).toBeGreaterThan(at("follow logs -f target"));
    expect(at("redis-cli PING")).toBeLessThan(at("ip link add"));
    expect(at("follow logs -f router-1")).toBeGreaterThan(at("ip link add"));
    expect(log.filter((line) => line.includes("ip route"))).toEqual([
      "inject: nsenter -t 100 -n -- ip route replace 198.18.1.0/30 via 198.18.0.2",
    ]);
    expect(log.filter((line) => line.startsWith("prober"))).toEqual(["prober 4026100 4026102 4026101"]);
    await lab.close();
  });

  it("puts a fault in the namespace of its place, with the stamp of the injector", async () => {
    const { rig, log } = fakeRig();
    const lab = await openRigTopology(rig, TARGET, "tcp", ONE);
    const lines = await during(log, async () => {
      expect(await lab.fault("blackhole", { hop: "gw", toward: "client" })).toEqual({ t0: 5, t1: 9 });
      await lab.fault("blackhole");
      await lab.netem("delay 5ms", "client");
    });
    expect(lines).toEqual([
      "inject: nsenter -t 101 -n -- /opt/harness/inject blackhole 198.18.0.1 --via lnk-c",
      "inject: nsenter -t 102 -n -- /opt/harness/inject blackhole 198.18.1.1",
      "inject: nsenter -t 100 -n -- /opt/harness/inject netem lnk-t delay 5ms",
    ]);
    await lab.close();
  });

  it("operates one client at a time, and thaws a frozen client before its stop", async () => {
    const { rig, log, clients } = fakeRig();
    const lab = await openRigTopology(rig, TARGET);
    const client = await lab.probe(["198.18.0.2", "6379"], [{ target: "/tmp/x.json", content: "{}" }]);
    clients[0]!.stream.write('{"ev":"ready","t":1}\n');
    await client.until(["ready"], 1000);
    expect(log.some((line) => line.startsWith("exec -i client") && line.endsWith("/tmp/x.json < {}"))).toBe(true);
    await expect(lab.probe([])).rejects.toThrow("one client at a time");
    const lines = await during(log, async () => {
      await client.go();
      await client.freeze();
      await client.stop();
      await client.stop();
    });
    expect(lines.map((line) => line.split(" -- ").at(-1))).toEqual([
      "touch /tmp/go",
      "node: ctr -n k8s.io tasks pause id-client",
      "node: ctr -n k8s.io tasks resume id-client",
      'sh -c kill -9 "$(cat /tmp/probe.pid)"',
      "unfollow exec client -c",
    ]);
    const next = await lab.probe([]);
    clients[1]!.end();
    await Promise.resolve();
    // a client that ended has no process to stop
    expect(await during(log, () => next.stop())).toEqual(["unfollow exec client -c"]);
    await lab.close();
  });

  it("names each method that has no meaning in a cluster", async () => {
    const { rig } = fakeRig();
    const lab = await openRigTopology(rig, TARGET, "tcp", ONE);
    const none = undefined as never;
    await expect(lab.sibling(none, none, none)).rejects.toThrow("Lab.sibling has no meaning");
    await expect(lab.hostSysctl([{ key: "vm.swappiness", value: "1" }] as never)).rejects.toThrow("Lab.hostSysctl has no meaning");
    await expect(lab.hostSysctl([])).resolves.toBeUndefined();
    expect(await lab.restoreHost()).toEqual([]);
    await lab.close();
  });

  it("reads the resources of the target from its cgroup on the node, one time and as a series", async () => {
    const { rig, log } = fakeRig();
    const lab = await openRigTopology(rig, TARGET, "tcp", ONE);
    const cgroup = "/proc/1/root/sys/fs/cgroup/kubelet.slice/102.scope";
    const lines = await during(log, async () => {
      const one = await lab.resources();
      expect(one.series).toEqual([]);
      expect(await one.read()).toMatchObject({ cgroup, cpu: { usage: 9 }, memory: { current: 4096 }, network: null });
      const series = await lab.resources({ period: quantity(50, "ms"), cpuset: "0-1" });
      expect(series.series).toMatchObject([{ cgroup, cpu: { usage: 7 } }]);
      await series.stop();
      await one.stop();
    });
    expect(lines).toEqual([
      "sidecar waits on each CPU",
      `read nsenter -t 102 -n -- /opt/harness/resources read ${cgroup}`,
      `sidecar nsenter -t 102 -n -- /opt/harness/resources watch --period-ms 50 ${cgroup} on 0-1`,
      "sidecar stops",
      "sidecar stops",
    ]);
    await lab.close();
  });

  it("stops the reader of a client with that client", async () => {
    const { rig, log } = fakeRig();
    const lab = await openRigTopology(rig, TARGET);
    const client = await lab.probe([]);
    const reader = await client.resources();
    expect((await reader.read()).cgroup).toBe("/proc/1/root/sys/fs/cgroup/kubelet.slice/100.scope");
    expect(await during(log, () => client.stop())).toContain("sidecar stops");
    await lab.close();
  });

  it("tells why a series of the resources has no reading, and stops its reader", async () => {
    const { rig, log } = fakeRig({ noCgroup: true });
    const lab = await openRigTopology(rig, TARGET);
    await expect(lab.resources({ period: quantity(1, "s") })).rejects.toThrow("the container target: no cgroup folder");
    expect(log.at(-1)).toBe("sidecar stops");
    await lab.close();
  });

  it("starts each proxy after its links and its next hop, and gives the address that each element connects to", async () => {
    const { rig, log } = fakeRig();
    const near: Topology = { name: "near", hops: [TOX, { ...TOX, name: "second", port: 7000 }] };
    PODS.push("proxy-1");
    const lab = await openRigTopology(rig, TARGET, "tcp", near);
    expect(lab).toMatchObject({ serverIp: "198.18.2.2", targetIp: "198.18.0.2", targetPort: 6380 });
    const order = log.filter((line) => /touch \/proc|Ready pod\/proxy|logs -f proxy|ip link set lnk-t up/.test(line)).map((line) => line.replace(/ --timeout.*/, ""));
    expect(order.slice(-6)).toEqual([
      "node: touch /proc/103/root/tmp/linked",
      "wait --for=condition=Ready pod/proxy-2",
      "follow logs -f proxy-2 -c proxy-2",
      "node: touch /proc/105/root/tmp/linked",
      "wait --for=condition=Ready pod/proxy-1",
      "follow logs -f proxy-1 -c proxy-1",
    ]);
    expect(order.slice(0, -6).every((line) => line.endsWith("lnk-t up"))).toBe(true);
    await lab.close();
  });

  it("puts a fault at the sockets of a proxy, and at the next proxy for a router before it", async () => {
    const { rig, log, objects } = fakeRig();
    const lab = await openRigTopology(rig, TARGET, "tcp", LONG);
    expect(lab).toMatchObject({ serverIp: "198.18.3.2", targetIp: "198.18.1.2", targetPort: 6380 });
    expect(lab.topology).toMatchObject({ targetPeer: "198.18.3.1", hops: { gw: { target: "198.18.1.2:6380" }, tox: { client: "198.18.1.1", target: "198.18.3.2:6379", address: { client: "198.18.1.2", target: "198.18.2.1" } } } });
    expect(objects.find((each: any) => each.metadata.name === "proxy-2-files")).toMatchObject({ data: { "file-0": '{"upstream":"198.18.3.2:6379"}' } });
    // the proxy reaches the target through the second router
    expect(log).toContain("inject: nsenter -t 103 -n -- ip route replace 198.18.3.0/30 via 198.18.2.2");
    expect(log).toContain("inject: nsenter -t 103 -n -- sysctl -q -w net.ipv4.tcp_retries2=3");
    const lines = await during(log, async () => {
      await lab.fault("rst", { hop: "tox", toward: "target" });
      expect(await lab.toxic({ type: "timeout", stream: "downstream", attributes: { timeout: 20 } })).toEqual({ t0: 5, t1: 9 });
      await lab.toxic(null);
    });
    expect(lines).toEqual([
      "inject: nsenter -t 103 -n -- /opt/harness/inject rst 198.18.3.2",
      'inject: nsenter -t 103 -n -- /opt/harness/inject http POST 127.0.0.1:8474 /proxies/redis/toxics {"name":"fault","type":"timeout","stream":"downstream","toxicity":1,"attributes":{"timeout":20}}',
      "inject: nsenter -t 103 -n -- /opt/harness/inject http DELETE 127.0.0.1:8474 /proxies/redis/toxics/fault",
    ]);
    const { hops } = await lab.manifest({});
    expect(hops!.map((hop) => hop.name)).toEqual(["gw", "tox", "far"]);
    expect(hops![1]).toEqual({ name: "tox", kind: "proxy", image: "toxiproxy:2", id: "sha256:local/toxiproxy:2", settings: { idle: "none", ...TOX.files }, sysctls: { "net.ipv4.tcp_retries2": "0" } });
    await lab.close();
  });

  it("sends an event to the program or the console of a proxy, and refuses each other event", async () => {
    const { rig, log } = fakeRig();
    const lab = await openRigTopology(rig, TARGET, "tcp", { name: "long", hops: [...LONG.hops.slice(0, 2), { ...GW, name: "far" }] });
    const console = { port: 6432, user: "admin", database: "pool", query: "PAUSE" };
    expect(await lab.event({ hop: "tox", signal: "TERM" }, false, 7.6)).toEqual({ t0: 5, t1: 9 });
    expect(await lab.event({ hop: "tox", signal: "TERM" }, true)).toBeNull();
    expect(log.filter((line) => line.startsWith("debug proxy-2")).map((line) => line.includes("--target=proxy-2"))).toEqual([true]);
    expect(log).toContain("exec proxy-2 -c agent-1 -- /opt/harness/inject signal toxiproxy TERM --at 8");
    await lab.event({ hop: "tox", console });
    expect(log.at(-1)).toBe("inject: nsenter -t 103 -n -- /opt/harness/inject query 127.0.0.1:6432 admin pool PAUSE");
    expect(await lab.event({ hop: "tox", console }, true)).toBeNull();
    await lab.event({ hop: "tox", console: { ...console, undo: "RESUME" } }, true);
    expect(log.at(-1)).toMatch(/admin pool RESUME$/);
    await expect(lab.event({ hop: "tox", write: { path: "/tox.json", content: "{}" } })).rejects.toThrow("The write of Lab.event has no meaning in a lab in a cluster: a ConfigMap holds the files");
    await expect(lab.event({ hop: "gw", signal: "TERM" })).rejects.toThrow("the hop gw is a router");
    await expect(lab.event({ hop: "none", signal: "TERM" })).rejects.toThrow("the topology has no hop none");
    await lab.close();

    const { program: _, api: __, ...plain } = TOX;
    const other = await openRigTopology(fakeRig().rig, TARGET, "tcp", { name: "plain", hops: [GW, plain] });
    await expect(other.event({ hop: "tox", signal: "TERM" })).rejects.toThrow("names no program to signal");
    await expect(other.toxic(null)).rejects.toThrow("no hop with the API of Toxiproxy");
    await other.close();
  });

  it("gives the last lines of a proxy that does not start", async () => {
    const { rig, log } = fakeRig({ deny: "Ready pod/proxy-2" });
    await expect(openRigTopology(rig, TARGET, "tcp", LONG)).rejects.toThrow("the hop tox did not start: denied. Its last lines:");
    expect(log).toContain("logs proxy-2 -c proxy-2 --tail=30");
    expect(log.some((line) => line.startsWith("delete namespace"))).toBe(true);
  });

  it("signals the server through one container that shares its processes", async () => {
    const { rig, log } = fakeRig();
    const lab = await openRigTopology(rig, TARGET);
    expect(await lab.signal("STOP", 12.4)).toEqual({ t0: 5, t1: 9 });
    await lab.signal("KILL");
    const joins = log.filter((line) => line.startsWith("debug"));
    expect(joins).toHaveLength(1);
    expect(joins[0]).toContain("--image=local/harness:1 --image-pull-policy=Never --container=agent-1 --profile=general --arguments-only=true --target=target -- sleep infinity");
    expect(log.filter((line) => line.includes("inject signal"))).toEqual([
      "exec target -c agent-1 -- /opt/harness/inject signal redis-server STOP --at 12",
      "exec target -c agent-1 -- /opt/harness/inject signal redis-server KILL",
    ]);
    await lab.close();
  });

  it("tells when a container that joins the target ends at its start", async () => {
    const { rig } = fakeRig({ state: { terminated: { reason: "Error" } } });
    const lab = await openRigTopology(rig, TARGET);
    await expect(lab.agent("agent:1", ["run"])).rejects.toThrow("agent-1 ended at its start: Error");
    await lab.close();
  });

  it("records the images, the files and the routers in the manifest", async () => {
    const { rig } = fakeRig();
    const lab = await openRigTopology(rig, TARGET, "tcp", ONE);
    const manifest = await lab.manifest({ a: "1" });
    expect(manifest).toMatchObject({
      docker: "docker with kind",
      target: { image: "redis:7", id: "sha256:local/redis:7" },
      harness: { image: "harness:1" },
      client: { kind: "tcp", image: "client:1" },
      sysctls: { a: "1" },
      hops: [{ name: "gw", kind: "router", image: "router:1", settings: { form: "none", idle: "60" }, sysctls: { "net.netfilter.nf_conntrack_tcp_timeout_established": "60", "net.ipv4.icmp_ratelimit": "0" } }],
    });
    expect(Object.keys(manifest.target.files!)).toEqual(["/etc/a.conf", "/etc/b.conf"]);
    await lab.close();
  });

  it("closes the rig and removes the namespace, also when it does not open", async () => {
    const good = fakeRig();
    const lab = await openRigTopology(good.rig, TARGET);
    const lines = await during(good.log, () => lab.close());
    expect(lines.some((line) => line.startsWith("delete namespace topology-"))).toBe(true);
    expect(good.closedTimes()).toBe(1);

    const broken = fakeRig({ deny: "--for=condition=Ready" });
    await expect(openRigTopology(broken.rig, TARGET)).rejects.toThrow("denied");
    expect(broken.log.some((line) => line.startsWith("delete namespace"))).toBe(true);
    expect(broken.closedTimes()).toBe(1);

    const refused = fakeRig();
    await expect(openRigTopology(refused.rig, { ...TARGET, limits: {} } as Target)).rejects.toThrow("the limits of the target");
    expect(refused.log).toEqual([]);
    expect(refused.closedTimes()).toBe(1);
  });
});
