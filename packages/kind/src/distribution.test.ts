import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  DISTRIBUTION_PARTS,
  K3S_START_SCRIPT,
  K3S_TOKEN_VARIABLE,
  distributionPairs,
  distributionProblems,
  distributionReading,
  distributionTable,
  k3sArguments,
  k3sKubeconfig,
  k3sNodeArguments,
  k3sProblems,
} from "./distribution.ts";
import type { KindCell } from "./cell.ts";
import { runKindCells } from "./run.ts";
import { KUBE_PROXY_MODES, NODE_IMAGES, kindConfig, nodeNames, scenario } from "./scenario.ts";
import { K3S, KIND, KUBECTL } from "./tools.ts";

const CELL = { mode: "iptables", mesh: undefined, vip: undefined, pulsar: undefined, template: "T18", trigger: { kind: "app-stall" } } as unknown as KindCell;

describe("the arguments of k3s", () => {
  it("gives each node the labels, the subnets and the taint of the kind cluster", () => {
    const s = scenario("lab-pair", "iptables", 2, "1.37", true);
    const config = kindConfig(s);
    for (const [at, node] of nodeNames(s).entries()) {
      const args = k3sArguments(s, node);
      expect(args[0]).toBe(at === 0 ? "server" : "agent");
      const labels = args.flatMap((arg) => (arg.startsWith("--node-label=") ? [arg.slice("--node-label=".length)] : []));
      expect(labels).toEqual(Object.entries(config.nodes[at]!.labels).map(([name, value]) => `${name}=${value}`));
    }
    const server = k3sArguments(s, "lab-pair-control-plane");
    expect(server).toEqual(expect.arrayContaining([`--cluster-cidr=${config.networking.podSubnet}`, `--service-cidr=${config.networking.serviceSubnet}`, "--tls-san=lab-pair-control-plane"]));
    expect(server).toContain("--node-taint=node-role.kubernetes.io/control-plane:NoSchedule");
    expect(k3sArguments(s, "lab-pair-worker2")).toContain("--server=https://lab-pair-control-plane:6443");
    // the pods of a cluster of one node are on its control plane
    expect(k3sArguments(scenario("one", "iptables", 0), "one-control-plane").join(" ")).not.toContain("taint");
  });

  it("gives kube-proxy the mode and the sync periods of the scenario", () => {
    for (const mode of KUBE_PROXY_MODES) {
      const args = k3sArguments(scenario("lab", mode, 1), "lab-worker");
      expect(args).toContain(`--kube-proxy-arg=proxy-mode=${mode}`);
      expect(args.filter((arg) => arg.includes("sync-period"))).toEqual(mode === "nftables" ? [] : [`--kube-proxy-arg=${mode}-min-sync-period=1s`, `--kube-proxy-arg=${mode}-sync-period=30s`]);
    }
    const slow = scenario("lab", "nftables", 1);
    const changed = { ...slow, kubeProxy: { ...slow.kubeProxy!, syncPeriod: { value: 5, unit: "s" } as const } };
    expect(() => k3sArguments(changed, "lab-worker")).toThrow(/no flag for the sync periods of nftables/);
  });

  it("refuses what k3s cannot hold", () => {
    expect(k3sProblems(scenario("lab", "iptables", 2))).toEqual([]);
    expect(k3sProblems(scenario("lab", "cilium", 2))).toEqual([expect.stringMatching(/cilium/)]);
    expect(k3sProblems(scenario("lab", "iptables", 2, "1.36"))).toEqual([expect.stringMatching(/no pinned binary for Kubernetes 1.36/)]);
    expect(() => k3sArguments(scenario("lab", "cilium", 1), "lab-worker")).toThrow(/cilium/);
    expect(() => k3sArguments(scenario("lab", "iptables", 1), "other")).toThrow(/no node other/);
  });

  it("starts each node from the node image of kind, and shows no token", () => {
    const s = scenario("lab", "iptables", 1);
    const [server, worker] = nodeNames(s).map((node) => k3sNodeArguments(s, node, "systems-lab", { binary: "/cache/k3s", images: "/work/images" })) as [string[], string[]];
    for (const args of [server, worker]) {
      expect(args).toContain(NODE_IMAGES["1.37"]!.image);
      expect(args).toContain(`--env=${K3S_TOKEN_VARIABLE}`);
      expect(args).toContain("--volume=/cache/k3s:/usr/local/bin/k3s:ro");
      // each argument after the image is for the script, thus the arguments of k3s come last
      expect(args.slice(args.indexOf("k3s-node") + 1)).toEqual(k3sArguments(s, args === server ? "lab-control-plane" : "lab-worker"));
    }
    expect(server).toContain("--publish=127.0.0.1::6443/tcp");
    expect(worker.join(" ")).not.toContain("publish");
  });

  it("has a start script that a shell can read", () => {
    const check = spawnSync("bash", ["-n", "-c", K3S_START_SCRIPT], { encoding: "utf8" });
    expect(check.stderr).toBe("");
    expect(check.status).toBe(0);
  });

  it("gives the kubeconfig the address of the caller", () => {
    const text = "clusters:\n- cluster:\n    certificate-authority-data: QQ==\n    server: https://127.0.0.1:6443\n  name: default\n";
    expect(k3sKubeconfig(text, "https://lab-control-plane:6443")).toBe(text.replace("127.0.0.1", "lab-control-plane"));
    expect(() => k3sKubeconfig("clusters: []\n", "https://x:1")).toThrow(/has 0 servers/);
  });

  it("pins the binary of the VM tier of the harness", () => {
    const pin = JSON.parse(readFileSync(new URL("../../harness/vm/k3s.json", import.meta.url), "utf8")) as { version: string; sha256: string };
    expect({ version: K3S.version, sha256: K3S.assets["linux-x64"]!.sha256 }).toEqual(pin);
    expect(decodeURIComponent(K3S.assets["linux-x64"]!.url)).toContain(`/${pin.version}/`);
    // the table of the parts names the patch release of each distribution
    const patch = DISTRIBUTION_PARTS.find(({ part }) => part === "the patch release")!;
    expect(patch).toMatchObject({ kind: KUBECTL.version, k3s: K3S.version.split("+")[0] });
    expect(KIND.version).toBe("v0.33.0");
  });
});

describe("the comparison of the two distributions", () => {
  it("refuses a cell that needs a part of kind, before a cluster", async () => {
    expect(distributionProblems(CELL)).toEqual([]);
    expect(distributionProblems({ ...CELL, trigger: { kind: "freeze-process" } } as unknown as KindCell)).toEqual([]);
    const frozen = { ...CELL, template: "T07", trigger: { kind: "freeze-process" } } as unknown as KindCell;
    expect(distributionProblems(frozen)).toEqual([expect.stringMatching(/one process/)]);
    for (const change of [{ mode: "cilium" }, { mesh: {} }, { vip: {} }, { pulsar: {} }]) expect(distributionProblems({ ...CELL, ...change } as unknown as KindCell)).toHaveLength(1);
    const cell = { ...CELL, name: "a cell", mode: "cilium" } as KindCell;
    await expect(runKindCells([cell], { out: "/nowhere", log: () => undefined, distribution: "k3s" })).rejects.toThrow(/k3s cannot hold each cell/);
  });

  it("reads a law only when the cell holds on the two", () => {
    expect(distributionReading("holds", "holds")).toBe("law");
    expect(distributionReading("holds", "fails")).toBe("kind-only");
    expect(distributionReading("fails", "holds")).toBe("k3s-only");
    expect(distributionReading("fails", "fails")).toBe("neither");
    for (const open of ["extend", "measured", "calibration", "void"] as const) {
      expect(distributionReading("holds", open)).toBe("undecided");
      expect(distributionReading(open, "fails")).toBe("undecided");
    }
  });

  it("joins the results by the cell, and prints each pair", () => {
    const at = (name: string, decision: "holds" | "fails", value: number | null) => ({ name, decision, median: value === null ? null : { value, unit: "s" } });
    const pairs = distributionPairs([at("one", "holds", 1.23456), at("two", "holds", null)], [at("one", "fails", 2), at("three", "holds", 3)]);
    expect(pairs.map(({ name, reading }) => [name, reading])).toEqual([["one", "kind-only"], ["two", "undecided"], ["three", "undecided"]]);
    expect(distributionTable(pairs).split("\n").slice(2)).toEqual([
      "| one | holds, 1.235 s | fails, 2 s | kind-only |",
      "| two | holds | no result | undecided |",
      "| three | no result | holds, 3 s | undecided |",
    ]);
  });
});
