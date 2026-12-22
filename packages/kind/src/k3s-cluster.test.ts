import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCluster } from "./cluster.ts";
import { createK3sCluster } from "./k3s-cluster.ts";
import { scenario } from "./scenario.ts";
import { K3S } from "./tools.ts";

/** One start of a program: its name, its arguments, the environment and the text on its standard input. */
interface Start {
  readonly program: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  input: string;
}

const lab = vi.hoisted(() => ({ starts: [] as Start[], answer: (_line: string): string => "" }));

// no program starts here: each one gives its answer from `lab.answer`, and a throw is its failure
vi.mock("node:child_process", async (original) => {
  const execFile = Object.assign(() => undefined, {
    [promisify.custom]: (program: string, args: string[], options: { env: Record<string, string | undefined> }) => {
      const start: Start = { program, args, env: options.env, input: "" };
      lab.starts.push(start);
      const result = Promise.resolve().then(() => ({ stdout: lab.answer([program, ...args].join(" ")), stderr: "" }));
      return Object.assign(result, { child: { stdin: { end: (text: string) => (start.input = text) } } });
    },
  });
  return { ...(await original<typeof import("node:child_process")>()), execFile };
});
vi.mock("./tools.ts", async (original) => ({
  ...(await original<typeof import("./tools.ts")>()),
  ensureTool: async (tool: { name: string }) => `/tools/${tool.name}`,
}));

const KUBECONFIG = "clusters:\n- cluster:\n    server: https://127.0.0.1:6443\n";
const VIEW = JSON.stringify({
  clusters: [{ cluster: { server: "https://lab-control-plane:6443", "certificate-authority-data": "CA" } }],
  users: [{ user: { "client-certificate-data": "CERT", "client-key-data": "KEY" } }],
});
const NODES = JSON.stringify({ items: [{ metadata: { name: "lab-worker" }, status: { nodeInfo: { kubeletVersion: "v1.37.0+k3s1", osImage: "Debian" } } }] });

/** This function gives the answers of a host with one other Docker network. The nodes are ready at the poll with this number. */
const host = (readyAt: number, over: (line: string) => string | undefined = () => undefined) => {
  let polls = 0;
  return (line: string): string => {
    const own = over(line);
    if (own !== undefined) return own;
    if (line === "docker network ls -q") return "n1\n";
    if (line === "docker network inspect n1") return JSON.stringify([{ Name: "bridge", IPAM: { Config: [{ Subnet: "172.17.0.0/16" }, { Subnet: "fd00::/64" }] } }]);
    if (line.startsWith("docker port ")) return "127.0.0.1:49153\n";
    if (line.endsWith("cat /etc/rancher/k3s/k3s.yaml")) return KUBECONFIG;
    if (line.includes("jsonpath={range")) return (polls += 1) >= readyAt ? "True\nTrue\n" : "True\nFalse\n";
    if (line.includes("deployment coredns")) return "1";
    if (line.includes("config view")) return VIEW;
    if (line.includes("get nodes -o json")) return NODES;
    if (line.includes("version -o json")) return JSON.stringify({ serverVersion: { gitVersion: "v1.37.0+k3s1" } });
    if (line.includes("configmap kube-proxy")) return JSON.stringify({ data: { "config.conf": 'mode: "iptables"\n' } });
    if (line.includes("proxyMode")) return "iptables\n";
    if (line.startsWith("docker version")) return "29.0.0\n";
    return "";
  };
};
const lines = (): string[] => lab.starts.map(({ program, args }) => [program, ...args].join(" "));

describe("a cluster with no program behind it", () => {
  const pair = scenario("lab", "iptables", 1);
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "k3s-cluster-"));
    lab.starts.length = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("starts each node of k3s, and waits until each one is ready", async () => {
    lab.answer = host(2);
    const cluster = await createK3sCluster(pair, dir);
    expect(cluster.nodes).toEqual(["lab-control-plane", "lab-worker"]);
    const made = lines().indexOf("docker network create systems-lab");
    const runs = lab.starts.filter(({ program, args }) => program === "docker" && args[0] === "run");
    expect(made).toBeGreaterThan(-1);
    expect(runs).toHaveLength(2);
    expect(lab.starts.indexOf(runs[0]!)).toBeGreaterThan(made);
    expect(lines().filter((line) => line.includes("jsonpath={range"))).toHaveLength(2);
    // the file for the host has the port that Docker gave
    expect(readFileSync(cluster.kubeconfig, "utf8")).toContain("server: https://127.0.0.1:49153");
    // the token is one value for the two nodes, and no argument shows it
    const [one, two] = runs.map(({ env }) => env["K3S_TOKEN"]);
    expect(one).toMatch(/^[0-9a-f]{32}$/);
    expect(two).toBe(one);
    expect(lines().join("\n")).not.toContain(one);
  });

  it("gives a cell the methods of a kind cluster", async () => {
    lab.answer = host(1);
    const cluster = await createK3sCluster(pair, dir);
    await cluster.load("lab/server:1");
    const loads = lines().filter((line) => line.includes("images import"));
    expect(loads).toHaveLength(2);
    expect(loads[1]).toContain("docker exec lab-worker ctr --namespace=k8s.io");
    expect(loads[1]).toContain("/lab-images/lab-server-1.tar");
    expect(readdirSync(join(dir, "images"))).toEqual([]);
    expect(await cluster.credentials()).toEqual({ server: "https://lab-control-plane:6443", ca: "CA", cert: "CERT", key: "KEY" });
    expect(readFileSync(join(dir, "kubeconfig.internal"), "utf8")).toContain("https://lab-control-plane:6443");
    await cluster.apply([{ kind: "Pod" }]);
    expect(JSON.parse(lab.starts.at(-1)!.input)).toEqual({ apiVersion: "v1", kind: "List", items: [{ kind: "Pod" }] });
    const manifest = await cluster.manifest();
    expect(manifest).toMatchObject({ server: "v1.37.0+k3s1", mode: "iptables", docker: "29.0.0", k3s: { version: K3S.version } });
    expect(manifest.nodes).toEqual([{ name: "lab-worker", kubelet: "v1.37.0+k3s1", kernel: "", runtime: "", os: "Debian" }]);
    await cluster.delete();
    expect(lines().slice(-2)).toEqual(["docker rm --force --volumes lab-control-plane lab-worker", "docker network rm systems-lab"]);
  });

  it("removes the nodes and the network when a node does not start", async () => {
    lab.answer = host(1, (line) => {
      if (line.startsWith("docker run ") && line.includes("lab-worker")) throw Object.assign(new Error("exit 125"), { stderr: "no space left on device" });
      return undefined;
    });
    await expect(createK3sCluster(pair, dir)).rejects.toThrow(/no space left on device/);
    expect(lines().slice(-2)).toEqual(["docker rm --force --volumes lab-control-plane lab-worker", "docker network rm systems-lab"]);
  });

  it("starts nothing when a Docker network has the subnet of the pods", async () => {
    lab.answer = host(1, (line) => (line.startsWith("docker network inspect") ? JSON.stringify([{ Name: "other", IPAM: { Config: [{ Subnet: pair.podSubnet }] } }]) : undefined));
    for (const create of [createK3sCluster, createCluster]) await expect(create(pair, dir)).rejects.toThrow(/overlaps the Docker network other/);
    expect(lines().some((line) => /network create|docker run|create cluster/.test(line))).toBe(false);
    await expect(createK3sCluster(scenario("lab", "cilium", 1), dir)).rejects.toThrow(/cilium/);
  });

  it("makes the same nodes and network with kind", async () => {
    lab.answer = host(1);
    const cluster = await createCluster(pair, dir);
    expect(cluster).toMatchObject({ nodes: ["lab-control-plane", "lab-worker"], network: "systems-lab" });
    const create = lab.starts.find(({ args }) => args[0] === "create")!;
    expect(create.env["KIND_EXPERIMENTAL_DOCKER_NETWORK"]).toBe("systems-lab");
    expect(create.args.slice(-2)).toEqual(["--wait", "180s"]);
    expect(await cluster.manifest()).toMatchObject({ mode: "iptables", docker: "29.0.0" });
    expect((await cluster.manifest()).k3s).toBeUndefined();
    await cluster.delete();
    expect(lines().at(-1)).toBe("docker network rm systems-lab");
  });
});
