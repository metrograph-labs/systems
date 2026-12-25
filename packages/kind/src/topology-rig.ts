import { execFile, spawn } from "node:child_process";
import { join } from "node:path";
import { clientOf, execIn, harnessImage, imageOf, routerImage, targetImageOf, withLimits, withPid } from "@mark1russell7/harness";
import type { StartedTestContainer } from "testcontainers";
import type { Cluster } from "./cluster.ts";
import { command } from "./cluster.ts";
import { localPin } from "./lab.ts";
import { KUBECTL, ensureTool } from "./tools.ts";
import type { ExecOutput, Follower, TopologyRig } from "./topology.ts";

/** This function starts a program and gives its streams to the caller, until its end or its stop. */
export const follow = (
  program: string,
  args: readonly string[],
  consume: (stream: NodeJS.ReadableStream) => void,
  said: (text: string) => void,
): Follower => {
  const child = spawn(program, [...args], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  consume(child.stdout);
  child.stderr.on("data", (chunk: Buffer) => said(chunk.toString().trim()));
  return {
    ended: new Promise((resolve) => {
      // a program that does not start gives an error and no close
      child.on("error", (error) => {
        said(error.message);
        resolve();
      });
      child.on("close", () => resolve());
    }),
    stop: () => {
      child.kill("SIGKILL");
    },
  };
};

/** This pattern matches the last line that `kubectl exec` writes when a command ends with a code that is not 0. */
const ENDED = /(?:^|\n)command terminated with exit code (\d+)\n?$/;

/**
 * This function reads the output of `kubectl exec`. `kubectl` ends with the code of the command and writes a line about it. A code
 * with no such line is a failure of `kubectl` itself, thus the function throws: such a failure is no result of the command.
 */
export const execOutputOf = (code: number, stdout: string, stderr: string): ExecOutput => {
  if (code === 0) return { stdout, stderr, code };
  const found = ENDED.exec(stderr);
  if (found === null || Number(found[1]) !== code) throw new Error(`kubectl exec did not start the command: ${stderr.trim()}`);
  return { stdout, stderr: stderr.slice(0, found.index), code };
};

/** This function starts a program of `kubectl exec`, and gives the output of its command. It rejects at the limit. */
export const outputIn = (program: string, args: readonly string[], limitMs: number): Promise<ExecOutput> =>
  new Promise((resolve, reject) => {
    execFile(program, [...args], { maxBuffer: 16 * 1024 * 1024, timeout: limitMs, killSignal: "SIGKILL", windowsHide: true }, (error, stdout, stderr) => {
      if (error !== null && typeof error.code !== "number") return reject(new Error(`${program} did not end in ${limitMs} ms or did not start: ${error.message}`));
      try {
        resolve(execOutputOf(error === null ? 0 : Number(error.code), stdout, stderr));
      } catch (failure) {
        reject(failure);
      }
    });
  });

/** This function gives the rig of a topology on the last node of a kind cluster. */
export const clusterRig = async (cluster: Cluster): Promise<TopologyRig> => {
  const node = cluster.nodes.at(-1)!;
  const image = await harnessImage();
  const kubectl = await ensureTool(KUBECTL);
  const { GenericContainer } = await import("testcontainers");
  const opened: StartedTestContainer[] = [];
  // only the injector shares the PID namespace of the node: the commands of its network namespaces name a PID of the node
  const injector = await withPid(new GenericContainer(image), `container:${node}`).withPrivilegedMode().withNetworkMode("none").start();
  opened.push(injector);
  const access = ["--kubeconfig", cluster.kubeconfig, "--cache-dir", join(cluster.dir, "kubectl-cache")];
  return {
    node,
    images: { client: clientOf, target: targetImageOf, harness: harnessImage, router: routerImage, proxy: imageOf },
    async load(wanted) {
      const local = wanted.includes("@sha256:") ? await localPin(wanted) : wanted;
      await cluster.load(local);
      return local;
    },
    imageId: async (local) => (await command("docker", ["image", "inspect", "--format", "{{.Id}}", local])).trim(),
    async versions() {
      const { docker, kind, server } = await cluster.manifest();
      return `${docker} with ${kind} and Kubernetes ${server}`;
    },
    apply: (objects) => cluster.apply(objects),
    kubectl: (args, input) => cluster.kubectl(args, input),
    follow: (args, consume, said) => follow(kubectl, [...access, ...args], consume, said),
    output: (args, limitMs) => outputIn(kubectl, [...access, ...args], limitMs),
    onNode: (argv) => cluster.exec(node, argv),
    inject: execIn(injector),
    async prober(netns, consume) {
      const prober = await new GenericContainer(image)
        .withPrivilegedMode()
        .withNetworkMode("none")
        .withCommand(["/opt/harness/prober", ...netns.map(String)])
        .withLogConsumer(consume)
        .start();
      opened.push(prober);
    },
    async sidecar(argv, consume, cpuset) {
      const stock = withLimits(withPid(new GenericContainer(image), `container:${node}`).withPrivilegedMode().withNetworkMode("none"), cpuset === undefined ? undefined : { cpuset });
      const container = await (argv === undefined ? stock : stock.withCommand([...argv]).withLogConsumer(consume)).start();
      opened.push(container);
      return { exec: execIn(container), stop: () => container.stop({ timeout: 0 }) };
    },
    async close() {
      for (const container of opened.splice(0).reverse()) await container.stop({ timeout: 0 }).catch(() => undefined);
    },
  };
};
