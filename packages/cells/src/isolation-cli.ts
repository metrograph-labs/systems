// The workflow Isolation ladder: it measures the start time and the memory of each rung on a fresh runner, and writes the
// record to the file of the first argument. The last line of the output is the same record in one line of JSON.
//
//   pnpm exec tsx packages/cells/src/isolation-cli.ts <file>

import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { createCluster, scenario } from "@mark1russell7/kind";
import type { Instance, Machine, Rung } from "./isolation.ts";
import { availableOf, rungCost } from "./isolation.ts";

const file = process.argv[2];
if (file === undefined) throw new Error("give the file of the record");

/** The image of the containers and of the pods. */
const IMAGE = "node:24.21.0-alpine@sha256:ebfe2f90462722a7a4de65e91990e97fe0d401c70e0e762c5b53302f905ec1c1";
/** A pod names the image by a tag, because `kind load` keeps no digest. */
const POD_IMAGE = "isolation-ladder:local";
const HOLD = "setInterval(() => {}, 1e6);";
const PROGRAM = `process.stdout.write("ready"); process.on("SIGTERM", () => process.exit(0)); ${HOLD}`;

/** This function waits for the first text of a program. A program that ends before it is an error. */
const firstText = async (child: ChildProcess): Promise<void> => {
  await Promise.race([
    once(child.stdout!, "data"),
    once(child, "exit").then(([code]) => Promise.reject(new Error(`the program ended before its first text, with the code ${code}`))),
  ]);
};

const run = async (program: string, args: readonly string[]): Promise<void> => {
  const [code] = await once(spawn(program, args, { stdio: ["ignore", "ignore", "inherit"] }), "exit");
  if (code !== 0) throw new Error(`${program} ${args[0]} ended with the code ${code}`);
};

const programRung = (id: string, program: string, args: (name: string) => readonly string[], end: (child: ChildProcess, name: string) => Promise<void>): Rung => ({
  id,
  starts: 20,
  async start(name): Promise<Instance> {
    const child = spawn(program, args(name), { stdio: ["ignore", "pipe", "inherit"] });
    await firstText(child);
    return {
      async stop() {
        const ended = once(child, "exit");
        await end(child, name);
        await ended;
      },
    };
  },
});

const processRung = programRung("process", process.execPath, () => ["-e", PROGRAM], (child) => {
  child.kill("SIGKILL");
  return Promise.resolve();
});

const containerRung = programRung("container", "docker", (name) => ["run", "--rm", "--name", name, IMAGE, "node", "-e", PROGRAM], (_, name) => run("docker", ["kill", name]));

const workerRung: Rung = {
  id: "worker",
  starts: 20,
  async start() {
    const worker = new Worker(`require("node:worker_threads").parentPort.postMessage("ready"); ${HOLD}`, { eval: true });
    await once(worker, "message");
    return { stop: async () => void (await worker.terminate()) };
  },
};

const machine: Machine = {
  now: () => performance.now(),
  available: () => availableOf(readFileSync("/proc/meminfo", "utf8")),
  settle: () => sleep(3000),
};
const options = { parallel: 8, rounds: 3 };

await run("docker", ["pull", "--quiet", IMAGE]);
const rungs = [];
for (const rung of [processRung, workerRung, containerRung]) rungs.push(await rungCost(rung, machine, options));

await run("docker", ["tag", IMAGE, POD_IMAGE]);
await machine.settle();
const before = machine.available();
const from = machine.now();
const cluster = await createCluster(scenario("isolation", "iptables", 1), mkdtempSync(join(tmpdir(), "isolation-")));
const createdMs = Math.round(machine.now() - from);
try {
  // the first minute of a cluster has the start of its own pods
  await sleep(60_000);
  const clusterMiB = Math.round(before - machine.available());
  await cluster.load(POD_IMAGE);
  const podRung: Rung = {
    id: "kind-namespace",
    starts: 10,
    async start(name) {
      await cluster.apply([
        { apiVersion: "v1", kind: "Namespace", metadata: { name } },
        // the account of the pod is not the default one, because the controller makes that one a moment after the namespace
        { apiVersion: "v1", kind: "ServiceAccount", metadata: { name: "run", namespace: name }, automountServiceAccountToken: false },
        {
          apiVersion: "v1",
          kind: "Pod",
          metadata: { name: "run", namespace: name },
          spec: {
            serviceAccountName: "run",
            terminationGracePeriodSeconds: 0,
            containers: [{ name: "run", image: POD_IMAGE, imagePullPolicy: "Never", command: ["node", "-e", PROGRAM] }],
          },
        },
      ]);
      await cluster.kubectl(["-n", name, "wait", "--for=condition=Ready", "pod/run", "--timeout=120s"]);
      return { stop: async () => void (await cluster.kubectl(["delete", "namespace", name, "--wait=true"])) };
    },
  };
  rungs.push(await rungCost(podRung, machine, options));
  const record = {
    at: new Date().toISOString(),
    run: process.env["GITHUB_RUN_ID"] ?? null,
    runner: { image: process.env["ImageVersion"] ?? null, cpus: availableParallelism(), memoryMiB: Math.round(totalmem() / 2 ** 20), node: process.version },
    cluster: { nodes: 2, createdMs, memoryMiB: clusterMiB },
    rungs,
  };
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
  process.stdout.write(`isolation-ladder: ${JSON.stringify(record)}\n`);
} finally {
  await cluster.delete();
}
