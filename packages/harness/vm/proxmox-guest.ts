import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { release } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

/**
 * This program tells if the API of Proxmox VE operates in its guest. It makes a token, then it takes one machine
 * through its life on port 8006: create, start, stop and remove. It writes the record to the output folder of the run.
 *
 * It operates as root in the guest `proxmox` only, and Node starts it with no build and no install. Thus it imports
 * only the modules of Node. The guest and its token end with the run.
 */

const API = { host: "127.0.0.1", port: 8006 } as const;
/** The node signs the certificate of its API with this authority. The certificate names the loopback address. */
const AUTHORITY = "/etc/pve/pve-root-ca.pem";
const VMID = 100;
const POLL_MS = 500;
/** A task of the API ends in this time, in ms. The machine operates in the emulation of QEMU, and it has no disk. */
const TASK_LIMIT_MS = 60_000;

/** One request to the API: its method, its path after `/api2/json` and its form. It gives the field `data` of the reply. */
export type ProxmoxCall = (method: "GET" | "POST" | "DELETE", path: string, form?: Readonly<Record<string, string>>) => Promise<unknown>;

/** The record of the check. */
export interface ProxmoxRecord {
  readonly format: "harness-vm-proxmox/1";
  /** This text is the version that the API gives. */
  readonly version: string;
  /** This text is the release of the kernel of the guest. */
  readonly kernel: string;
  /** Each number is the time from the request to the end of its task, in ms. */
  readonly ms: { readonly create: number; readonly start: number; readonly stop: number; readonly remove: number };
}

/** This function sends a request that starts a task, and waits until the task ends. A task that did not end well is an error. */
const operate = async (call: ProxmoxCall, node: string, method: "POST" | "DELETE", path: string, form?: Readonly<Record<string, string>>): Promise<number> => {
  const started = performance.now();
  const task = String(await call(method, path, form));
  for (;;) {
    const { status, exitstatus } = (await call("GET", `/nodes/${node}/tasks/${encodeURIComponent(task)}/status`)) as { readonly status: string; readonly exitstatus?: string };
    if (status === "stopped") {
      if (exitstatus !== "OK") throw new Error(`the task of ${method} ${path} ended with ${String(exitstatus)}`);
      return Math.round(performance.now() - started);
    }
    if (performance.now() - started >= TASK_LIMIT_MS) throw new Error(`the task of ${method} ${path} did not end in ${TASK_LIMIT_MS / 1000} s`);
    await sleep(POLL_MS);
  }
};

const machinesOf = async (call: ProxmoxCall, node: string): Promise<readonly number[]> =>
  ((await call("GET", `/nodes/${node}/qemu`)) as readonly { readonly vmid: number }[]).map(({ vmid }) => vmid);

/** This function takes one machine through its life, and gives the time of each step. No machine stays after it, also after a failed step. */
export const machineLife = async (call: ProxmoxCall): Promise<ProxmoxRecord["ms"]> => {
  const [first] = (await call("GET", "/nodes")) as readonly { readonly node: string }[];
  if (first === undefined) throw new Error("the API gives no node");
  const { node } = first;
  const path = `/nodes/${node}/qemu/${VMID}`;
  // the guest gives no KVM to its machines
  const create = await operate(call, node, "POST", `/nodes/${node}/qemu`, { vmid: String(VMID), name: "lab", kvm: "0", memory: "128" });
  try {
    const start = await operate(call, node, "POST", `${path}/status/start`);
    const { status } = (await call("GET", `${path}/status/current`)) as { readonly status: string };
    if (status !== "running") throw new Error(`the machine is ${status} after its start`);
    const stop = await operate(call, node, "POST", `${path}/status/stop`);
    const remove = await operate(call, node, "DELETE", path);
    const left = await machinesOf(call, node);
    if (left.length > 0) throw new Error(`the API still has the machines ${left.join(", ")}`);
    return { create, start, stop, remove };
  } catch (error) {
    // the first error is the result: an error of this removal does not hide it
    try {
      if ((await machinesOf(call, node)).includes(VMID)) {
        await operate(call, node, "POST", `${path}/status/stop`);
        await operate(call, node, "DELETE", path);
      }
    } catch (second) {
      process.stderr.write(`the removal of the machine failed: ${second instanceof Error ? second.message : String(second)}\n`);
    }
    throw error;
  }
};

const textOfCommand = (file: string, ...args: readonly string[]): string => {
  const result = spawnSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  if (result.status !== 0) throw new Error(`${file} ${args[0] ?? ""} gave status ${String(result.status)}`);
  return result.stdout.trim();
};

/** This function gives the calls of the API with a token. Each call examines the certificate against the authority of the node. */
const callWith = (token: string, ca: string): ProxmoxCall => (method, path, form) =>
  new Promise((resolve, reject) => {
    const body = form === undefined ? "" : new URLSearchParams(form).toString();
    const headers = { Authorization: `PVEAPIToken=${token}`, "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body) };
    const sent = request({ ...API, method, path: `/api2/json${path}`, headers, ca, timeout: 30_000 }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        if (response.statusCode !== 200) return reject(new Error(`${method} ${path} gave ${String(response.statusCode)} ${response.statusMessage ?? ""}: ${text.slice(0, 400)}`));
        return resolve((JSON.parse(text) as { readonly data: unknown }).data);
      });
    });
    sent.on("timeout", () => sent.destroy(new Error(`${method} ${path} gave no reply in 30 s`)));
    sent.on("error", reject);
    sent.end(body);
  });

const main = async (): Promise<void> => {
  const made = JSON.parse(textOfCommand("pveum", "user", "token", "add", "root@pam", "lab", "--privsep", "0", "--output-format", "json")) as { readonly "full-tokenid": string; readonly value: string };
  const call = callWith(`${made["full-tokenid"]}=${made.value}`, readFileSync(AUTHORITY, "utf8"));
  const { version } = (await call("GET", "/version")) as { readonly version: string };
  const installed = textOfCommand("dpkg-query", "-W", "-f", "${Version}", "pve-manager");
  if (version !== installed) throw new Error(`the API gives the version ${version}, and the disk has pve-manager ${installed}`);
  const record: ProxmoxRecord = { format: "harness-vm-proxmox/1", version, kernel: release(), ms: await machineLife(call) };
  const text = `${JSON.stringify(record, null, 2)}\n`;
  const out = process.env["VM_OUT"] ?? "/out";
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "proxmox.json"), text);
  process.stdout.write(text);
};

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((error: unknown) => {
    process.stdout.write(`::error::${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
