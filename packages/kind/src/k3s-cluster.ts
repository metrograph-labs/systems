import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Cluster } from "./cluster.ts";
import { command, credentialsOf, nodesOf, refuseOverlap } from "./cluster.ts";
import { K3S_API_PORT, K3S_IMAGES_FOLDER, K3S_TOKEN_VARIABLE, k3sKubeconfig, k3sNodeArguments, k3sProblems } from "./distribution.ts";
import type { KindScenario } from "./scenario.ts";
import { NODE_IMAGES, nodeNames } from "./scenario.ts";
import { K3S, KUBECTL, ensureTool, platformKey } from "./tools.ts";

/** The nodes of a k3s cluster and its DNS get this time in ms to be ready. The images of CoreDNS and of the sandbox come in it. */
const READY_MS = 240_000;
const POLL_MS = 1_000;
/** The last lines of the log of a node, for the message of a cluster that is not ready. */
const LOG_LINES = 40;

/**
 * This function makes a k3s cluster from a scenario of kind. The cluster has the same methods and the same node names, thus a
 * cell operates on it with no change. A cluster that is not ready in its time gives the logs of its nodes, then the
 * function deletes it.
 */
export const createK3sCluster = async (scenario: KindScenario, dir: string): Promise<Cluster> => {
  const problems = k3sProblems(scenario);
  if (problems.length > 0) throw new Error(`the scenario ${scenario.name}: ${problems.join("; ")}`);
  const binary = await ensureTool(K3S);
  const kubectlPath = await ensureTool(KUBECTL);
  const images = join(dir, "images");
  mkdirSync(images, { recursive: true });
  const kubeconfig = join(dir, "kubeconfig");
  const network = `systems-${scenario.name}`;
  await refuseOverlap(scenario, network);
  const nodes = nodeNames(scenario);
  const server = nodes[0]!;
  const env = { [K3S_TOKEN_VARIABLE]: randomBytes(16).toString("hex") };
  const kubectl = (args: readonly string[], input?: string) =>
    command(kubectlPath, ["--kubeconfig", kubeconfig, "--cache-dir", join(dir, "kubectl-cache"), ...args], input === undefined ? {} : { input });
  const exec = (node: string, argv: readonly string[]) => command("docker", ["exec", node, ...argv]);
  const remove = async (): Promise<void> => {
    await command("docker", ["rm", "--force", "--volumes", ...nodes]).catch(() => undefined);
    await command("docker", ["network", "rm", network]).catch(() => undefined);
  };
  const cluster: Cluster = {
    scenario,
    dir,
    kubeconfig,
    network,
    nodes,
    kubectl,
    async apply(objects) {
      await kubectl(["apply", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items: objects }));
    },
    exec,
    async load(image) {
      const name = `${image.replace(/[^a-z0-9]+/gi, "-")}.tar`;
      const file = join(images, name);
      try {
        await command("docker", ["save", "--output", file, image], { timeout: 900_000 });
        // the import of kind: each platform of the archive, and the digests as names
        const argv = ["ctr", "--namespace=k8s.io", "images", "import", "--all-platforms", "--digests", `${K3S_IMAGES_FOLDER}/${name}`];
        await Promise.all(nodes.map((node) => command("docker", ["exec", node, ...argv], { timeout: 900_000 })));
      } finally {
        rmSync(file, { force: true });
      }
    },
    async credentials() {
      const internal = join(dir, "kubeconfig.internal");
      writeFileSync(internal, k3sKubeconfig(await exec(server, ["cat", "/etc/rancher/k3s/k3s.yaml"]), `https://${server}:${K3S_API_PORT}`));
      return credentialsOf(kubectlPath, internal);
    },
    async manifest() {
      const version = JSON.parse(await kubectl(["version", "-o", "json"])) as { serverVersion?: { gitVersion?: string } };
      return {
        kind: "none, the lab starts k3s in the node image of kind",
        nodeImage: NODE_IMAGES[scenario.kubernetes]!.image,
        server: version.serverVersion?.gitVersion ?? "",
        // kube-proxy tells its mode on the port of its metrics
        mode: (await exec(nodes.at(-1)!, ["curl", "--silent", "--fail", "http://127.0.0.1:10249/proxyMode"])).trim(),
        docker: (await command("docker", ["version", "--format", "{{.Server.Version}}"])).trim(),
        nodes: await nodesOf(kubectl),
        k3s: { version: K3S.version, sha256: K3S.assets[platformKey()]!.sha256 },
      };
    },
    delete: remove,
  };
  try {
    await command("docker", ["network", "create", network]);
    for (const node of nodes) await command("docker", k3sNodeArguments(scenario, node, network, { binary, images }), { env });
    const port = (await command("docker", ["port", server, `${K3S_API_PORT}/tcp`])).trim().split(":").at(-1)!;
    const deadline = Date.now() + READY_MS;
    let last = "";
    for (;;) {
      try {
        writeFileSync(kubeconfig, k3sKubeconfig(await exec(server, ["cat", "/etc/rancher/k3s/k3s.yaml"]), `https://127.0.0.1:${port}`));
        const ready = (await kubectl(["get", "nodes", "-o", 'jsonpath={range .items[*]}{.status.conditions[?(@.type=="Ready")].status}{"\\n"}{end}'])).split("\n").filter((each) => each === "True").length;
        const dns = await kubectl(["-n", "kube-system", "get", "deployment", "coredns", "-o", "jsonpath={.status.availableReplicas}"]);
        if (ready === nodes.length && Number(dns) > 0) return cluster;
        last = `${ready} of ${nodes.length} nodes are ready, and ${Number(dns)} pods of CoreDNS are available`;
      } catch (error) {
        last = String(error);
      }
      if (Date.now() > deadline) {
        const logs = await Promise.all(nodes.map(async (node) => `${node}:\n${await command("docker", ["exec", node, "true"]).then(() => "it operates", String)}\n${await nodeLog(node)}`));
        throw new Error(`k3s is not ready after ${READY_MS / 1000} s: ${last}\n${logs.join("\n")}`);
      }
      await sleep(POLL_MS);
    }
  } catch (error) {
    await remove();
    throw error;
  }
};

/** This function gives the last lines of the log of a node. K3s writes its log to the standard error. */
const nodeLog = (node: string): Promise<string> => command("sh", ["-c", 'docker logs --tail "$2" "$1" 2>&1', "sh", node, String(LOG_LINES)]).catch(String);
