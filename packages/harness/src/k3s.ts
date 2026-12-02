import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { Agent, request } from "node:https";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isAlive, mustRun, outputOf, pipeTo, qemuArgs, sshArgs, statusOf, type GuestNode } from "./vm.ts";

/**
 * This file operates the k3s rung of layer E4 (SYS-85). Two guests of QEMU boot the pinned kernel of the VM tier: a
 * k3s server and a k3s agent. Each guest has its own kernel. A link of QEMU joins their second NICs, with no root on
 * the runner. The fault is a power-off of the agent: SIGKILL to its QEMU process. The kernel of the agent stops with
 * its pods, as in the loss of a real node.
 *
 * The workflow `k3s.yml` starts this file with Node, and Node removes the types. Thus this file imports only the
 * modules of Node and `vm.ts`. The command `arm` writes the record `k3s.json` in the folder `records`. The gate of
 * the rung (`k3s-tier.ts`) reads that record.
 */

const VM_FOLDER = fileURLToPath(new URL("../vm/", import.meta.url));

/** The format of the record of the k3s rung. */
export const K3S_FORMAT: K3sRecord["format"] = "harness-k3s/1";

/** The pin of the k3s binary: its release and the SHA-256 of the file `k3s` of that release. */
export interface K3sPin {
  readonly version: string;
  readonly sha256: string;
}

/** The first boot of one guest: the time from the start of QEMU to the first reply of ssh, and the kernel. */
export interface K3sBoot {
  readonly node: string;
  readonly ms: number;
  /** This text is the release of the kernel of the guest, as `uname -r` gives it. */
  readonly kernel: string;
}

/** The pod of the workload on the agent, as the API server and the runtime of the agent give it. */
export interface K3sPod {
  readonly uid: string;
  readonly restarts: number;
  /** This text is the ID of the container, from the status of the pod. */
  readonly container: string;
  /** This text is the ID of the ready sandbox of the pod, from `crictl` on the agent. */
  readonly sandbox: string;
}

/** The hold of the control: the two nodes stay Ready, with no fault. */
export interface K3sHold {
  readonly ms: number;
  readonly polls: number;
  /** This number is the count of the polls where a node was not Ready, or the Ready condition had a new transition time. */
  readonly changes: number;
}

/** One power-off of the agent. Each time is a time of the runner, in ms since the epoch. */
export interface K3sPowerOff {
  readonly index: number;
  /** This text tells why the run is void, or it is null for a counted run. A void run has no power-off. */
  readonly void: string | null;
  /** This number is the time of the SIGKILL to the QEMU of the agent. */
  readonly killedAt: number | null;
  /** This number is the start of the last poll that read the Ready condition `True`. */
  readonly lastReadyAt: number | null;
  /** This number is the end of the first poll that read the Ready condition `Unknown`, or null when no poll read it. */
  readonly unknownAt: number | null;
  /** This text is the `lastTransitionTime` of the Ready condition at that poll, from the clock of the server. */
  readonly transition: string | null;
  /** This number is the time of the boot of the agent after the power-off, to the first reply of ssh. */
  readonly bootMs: number | null;
  /** This number is the end of the first poll after that boot that read the Ready condition `True`. */
  readonly readyAt: number | null;
  readonly before: K3sPod | null;
  /** This value is the pod after the return, or the last value that a poll read when the time limit passed. */
  readonly after: K3sPod | null;
}

/** The record of one arm of the k3s rung. The command `arm` writes it after each step, thus a failed arm keeps its steps. */
export interface K3sRecord {
  readonly format: "harness-k3s/1";
  /** This text is the release of k3s, from `vm/k3s.json`. */
  readonly k3s: string;
  /** This text is the version of the API server, or null before the server answers. */
  readonly kubernetes: string | null;
  readonly boots: readonly K3sBoot[];
  /** This number is the time from the start of the server to the Ready condition `True` on the two nodes. */
  readonly readyMs: number | null;
  readonly hold: K3sHold | null;
  readonly runs: readonly K3sPowerOff[];
  /** This text is the error that stopped the arm, or null. */
  readonly error: string | null;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** This function gives the address of the k3s binary of a release. */
export const k3sUrl = (version: string): string => `https://github.com/k3s-io/k3s/releases/download/${encodeURIComponent(version)}/k3s`;

const CPUS = 2;
const MEMORY = "5G";
const LINK_PORT = 47_001;
/** This port of the runner goes to the API server in the server guest. */
const API_PORT = 16_443;
const ADDRESS: Readonly<Record<"server" | "agent", string>> = { server: "192.168.100.1", agent: "192.168.100.2" };
/** The pods pull their sandbox image from the registry of Kubernetes, not from Docker Hub. */
const PAUSE_IMAGE = "registry.k8s.io/pause:3.10";
const LABEL = "k3s-probe";
const BOOT_LIMIT_MS = 180_000;
const READY_LIMIT_MS = 420_000;
const HOLD_MS = 70_000;
/** The prediction of the loss is 39.6 s to 55.355 s, thus this limit gives no false void. */
const UNKNOWN_LIMIT_MS = 120_000;
const RETURN_LIMIT_MS = 300_000;
/** A run starts only when the agent is Ready with no taint of the controller. After this time, the run is void. */
const SETTLE_LIMIT_MS = 300_000;
const POLL_MS = 250;
const CONTROLLER_TAINTS = new Set(["node.kubernetes.io/unreachable", "node.kubernetes.io/not-ready"]);

const nodeOf = (name: "server" | "agent", sshPort: number, mode: "listen" | "connect", mac: string): GuestNode => ({
  name,
  drive: `${name}.qcow2`,
  console: `${name}.console.log`,
  pid: `${name}.pid`,
  memory: MEMORY,
  sshPort,
  ...(name === "server" ? { forwards: [[API_PORT, 6443]] as const } : {}),
  link: { mode, port: LINK_PORT, mac },
});

const SERVER = nodeOf("server", 2223, "listen", "52:54:00:00:01:01");
const AGENT = nodeOf("agent", 2224, "connect", "52:54:00:00:01:02");

/** This function gives the argv of ssh for one shell line in a guest. The shell of the guest reads the line. */
const remote = (out: string, node: GuestNode, line: string): readonly string[] => sshArgs(out, [line], node.sshPort);

/** This function gives the output of a shell line in a guest, or null when the line fails. */
const remoteOutput = (out: string, node: GuestNode, line: string): string | null => {
  try {
    return outputOf("ssh", remote(out, node, line));
  } catch {
    return null;
  }
};

/** This function gives the systemd unit of k3s on one node. The unit gives the second NIC its address before k3s starts. */
export const k3sUnit = (role: "server" | "agent", token: string): string => {
  const common = ["--node-name", role, "--node-ip", ADDRESS[role], "--flannel-iface", "eth1", "--pause-image", PAUSE_IMAGE];
  const command =
    role === "server"
      ? ["server", ...common, "--flannel-backend", "host-gw", "--disable", "traefik,servicelb,metrics-server,local-storage,coredns", "--disable-network-policy", "--disable-helm-controller", "--write-kubeconfig-mode", "600"]
      : ["agent", "--server", `https://${ADDRESS.server}:6443`, ...common];
  return [
    "[Unit]",
    `Description=k3s ${role}`,
    "After=lab-net.service",
    "Wants=lab-net.service",
    "",
    "[Service]",
    "Type=notify",
    `Environment=K3S_TOKEN=${token}`,
    "ExecStartPre=-/usr/sbin/ip link set eth1 up",
    `ExecStartPre=-/usr/sbin/ip address add ${ADDRESS[role]}/24 dev eth1`,
    `ExecStart=/usr/local/bin/k3s ${command.join(" ")}`,
    "KillMode=process",
    "Delegate=yes",
    "LimitNOFILE=1048576",
    "LimitNPROC=infinity",
    "TasksMax=infinity",
    "TimeoutStartSec=0",
    "Restart=always",
    "RestartSec=5s",
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
};

/** The workload: one pause container on the agent. A DaemonSet tolerates an unreachable node, thus no eviction replaces its pod. */
export const K3S_WORKLOAD: object = {
  apiVersion: "apps/v1",
  kind: "DaemonSet",
  metadata: { name: LABEL, namespace: "default" },
  spec: {
    selector: { matchLabels: { app: LABEL } },
    template: {
      metadata: { labels: { app: LABEL } },
      spec: { nodeSelector: { "kubernetes.io/hostname": "agent" }, terminationGracePeriodSeconds: 0, containers: [{ name: "pause", image: PAUSE_IMAGE }] },
    },
  },
};

/** The client of the API server: the admin credentials of `k3s.yaml`, on one kept TLS connection. */
interface Api {
  readonly get: (path: string) => Promise<unknown>;
}

const apiOf = (kubeconfig: string): Api => {
  const field = (name: string): Buffer => {
    const value = new RegExp(`${name}: (\\S+)`).exec(kubeconfig)?.[1];
    if (value === undefined) throw new Error(`k3s.yaml has no ${name}`);
    return Buffer.from(value, "base64");
  };
  const agent = new Agent({ keepAlive: true, maxSockets: 2, ca: field("certificate-authority-data"), cert: field("client-certificate-data"), key: field("client-key-data") });
  const get = (path: string): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const call = request({ host: "127.0.0.1", port: API_PORT, path, method: "GET", agent, timeout: 5_000, headers: { accept: "application/json" } }, (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if (response.statusCode !== 200) reject(new Error(`GET ${path} gave ${String(response.statusCode)}: ${text.slice(0, 200)}`));
          else resolve(JSON.parse(text));
        });
        response.on("error", reject);
      });
      call.on("timeout", () => call.destroy(new Error(`GET ${path} passed 5 s`)));
      call.on("error", reject);
      call.end();
    });
  return { get };
};

/** The Ready condition of a node and the taints of the node. A node that the API server does not give is `absent`. */
interface NodeView {
  readonly ready: string;
  readonly since: string | null;
  readonly taints: readonly string[];
}

interface NodeObject {
  readonly status?: { readonly conditions?: readonly { readonly type: string; readonly status: string; readonly lastTransitionTime?: string }[] };
  readonly spec?: { readonly taints?: readonly { readonly key: string }[] };
}

const nodeView = async (api: Api, name: string): Promise<NodeView> => {
  try {
    const node = (await api.get(`/api/v1/nodes/${name}`)) as NodeObject;
    const ready = node.status?.conditions?.find((each) => each.type === "Ready");
    return { ready: ready?.status ?? "absent", since: ready?.lastTransitionTime ?? null, taints: (node.spec?.taints ?? []).map((each) => each.key) };
  } catch {
    return { ready: "absent", since: null, taints: [] };
  }
};

interface PodObject {
  readonly metadata: { readonly uid: string; readonly deletionTimestamp?: string };
  readonly spec: { readonly nodeName?: string };
  readonly status?: {
    readonly conditions?: readonly { readonly type: string; readonly status: string }[];
    readonly containerStatuses?: readonly { readonly restartCount: number; readonly containerID?: string }[];
  };
}

/** The pod of the workload as the API server gives it, with its ready state. The sandbox comes from the agent. */
const podView = async (api: Api): Promise<(Omit<K3sPod, "sandbox"> & { readonly ready: boolean }) | null> => {
  try {
    const list = (await api.get(`/api/v1/namespaces/default/pods?labelSelector=app%3D${LABEL}`)) as { readonly items: readonly PodObject[] };
    const pod = list.items.find((each) => each.spec.nodeName === "agent" && each.metadata.deletionTimestamp === undefined);
    if (pod === undefined) return null;
    const container = pod.status?.containerStatuses?.[0];
    return {
      uid: pod.metadata.uid,
      ready: pod.status?.conditions?.some((each) => each.type === "Ready" && each.status === "True") === true,
      restarts: container?.restartCount ?? 0,
      container: container?.containerID ?? "",
    };
  } catch {
    return null;
  }
};

const sandboxOf = (out: string): string => (remoteOutput(out, AGENT, `k3s crictl pods --label app=${LABEL} --state ready -q`) ?? "").split("\n")[0]?.trim() ?? "";

/** This function polls a probe until it gives a value, or gives null after the time limit. */
const until = async <T>(limitMs: number, pollMs: number, probe: () => Promise<T | null>): Promise<T | null> => {
  const end = Date.now() + limitMs;
  for (;;) {
    const value = await probe();
    if (value !== null) return value;
    if (Date.now() >= end) return null;
    await sleep(pollMs);
  }
};

/** This function starts QEMU for one node, and waits for the first reply of ssh. */
const boot = async (out: string, node: GuestNode): Promise<K3sBoot> => {
  mustRun("qemu-system-x86_64", qemuArgs(out, CPUS, node));
  const started = Date.now();
  while (statusOf("ssh", remote(out, node, "true"), { silent: true }) !== 0) {
    if (Date.now() - started >= BOOT_LIMIT_MS) {
      const log = join(out, node.console);
      if (existsSync(log)) process.stdout.write(`${readFileSync(log, "utf8").split("\n").slice(-40).join("\n")}\n`);
      throw new Error(`the guest ${node.name} gave no ssh in ${BOOT_LIMIT_MS / 1000} s`);
    }
    await sleep(1_000);
  }
  const ms = Date.now() - started;
  const kernel = outputOf("ssh", remote(out, node, "uname -r"));
  process.stdout.write(`boot of ${node.name}: ${(ms / 1000).toFixed(1)} s to ssh, kernel ${kernel}\n`);
  return { node: node.name, ms, kernel };
};

const pidOf = (out: string, node: GuestNode): number | null => {
  const file = join(out, node.pid);
  return existsSync(file) ? Number(readFileSync(file, "utf8").trim()) : null;
};

const kill = async (out: string, node: GuestNode): Promise<void> => {
  const pid = pidOf(out, node);
  if (pid !== null && isAlive(pid)) {
    process.kill(pid, "SIGKILL");
    await until(10_000, 100, () => Promise.resolve(isAlive(pid) ? null : true));
  }
  rmSync(join(out, node.pid), { force: true });
};

/** This function installs the pinned binary and the unit on one node. Docker of the guest stops: k3s has its own containerd. */
const install = async (out: string, node: GuestNode, role: "server" | "agent", binary: string, token: string): Promise<void> => {
  mustRun("ssh", remote(out, node, "systemctl disable --now docker"), { quiet: true });
  await pipeTo(["cat", binary], ["ssh", ...remote(out, node, "cat > /usr/local/bin/k3s && chmod 755 /usr/local/bin/k3s")]);
  const unit = role === "server" ? "k3s" : "k3s-agent";
  mustRun("ssh", remote(out, node, `cat > /etc/systemd/system/${unit}.service`), { input: k3sUnit(role, token) });
  mustRun("ssh", remote(out, node, `systemctl daemon-reload && systemctl enable ${unit}`), { quiet: true });
};

/** This function prints the logs of k3s and the counters of the link on each node, after a failure. */
const diagnose = (out: string): void => {
  for (const node of [SERVER, AGENT]) {
    process.stdout.write(`--- ${node.name}\n`);
    statusOf("ssh", remote(out, node, "ip -s address show eth1; journalctl -u k3s -u k3s-agent --no-pager -n 60"));
  }
};

const powerOff = async (out: string, api: Api, run: Mutable<K3sPowerOff>): Promise<void> => {
  const settled = await until(SETTLE_LIMIT_MS, 1_000, async () => {
    const node = await nodeView(api, "agent");
    if (node.ready !== "True" || node.taints.some((each) => CONTROLLER_TAINTS.has(each))) return null;
    const pod = await podView(api);
    if (pod === null || !pod.ready) return null;
    const sandbox = sandboxOf(out);
    return sandbox === "" ? null : { uid: pod.uid, restarts: pod.restarts, container: pod.container, sandbox };
  });
  if (settled === null) {
    run.void = `the agent had no Ready condition True, no taint of the controller and a ready pod in ${SETTLE_LIMIT_MS / 1000} s`;
    return;
  }
  run.before = settled;
  // the dirty pages of the guest are not the subject of this rung, thus they go to the disk before the power-off
  mustRun("ssh", remote(out, AGENT, "sync"));
  const pid = pidOf(out, AGENT);
  if (pid === null || !isAlive(pid)) {
    run.void = "the QEMU of the agent was not alive before the power-off";
    return;
  }
  run.killedAt = Date.now();
  await kill(out, AGENT);
  let lastReadyAt = run.killedAt;
  const seen = await until(UNKNOWN_LIMIT_MS, POLL_MS, async () => {
    const started = Date.now();
    const node = await nodeView(api, "agent");
    if (node.ready === "Unknown") return { at: Date.now(), since: node.since };
    if (node.ready === "True") lastReadyAt = started;
    return null;
  });
  run.lastReadyAt = lastReadyAt;
  run.unknownAt = seen?.at ?? null;
  run.transition = seen?.since ?? null;
  // the agent boots again on the same disk, with a console file for each boot
  run.bootMs = (await boot(out, { ...AGENT, console: `agent.${run.index}.console.log` })).ms;
  run.readyAt = await until(RETURN_LIMIT_MS, POLL_MS, async () => ((await nodeView(api, "agent")).ready === "True" ? Date.now() : null));
  let last: K3sPod | null = null;
  const before = settled;
  run.after = await until(RETURN_LIMIT_MS, 1_000, async () => {
    const pod = await podView(api);
    if (pod === null || !pod.ready) return null;
    const sandbox = sandboxOf(out);
    if (sandbox === "") return null;
    last = { uid: pod.uid, restarts: pod.restarts, container: pod.container, sandbox };
    return sandbox !== before.sandbox || pod.restarts > before.restarts ? last : null;
  });
  run.after ??= last;
};

const seconds = (from: number | null, to: number | null): string => (from === null || to === null ? "none" : `${((to - from) / 1000).toFixed(2)} s`);

/**
 * This function operates the arm: two guests, k3s on each, the control hold and the power-offs. It writes the record
 * after each step, and the guests stop at the end, also after a failure.
 */
const runArm = async (out: string, count: number): Promise<number> => {
  const records = join(out, "records");
  mkdirSync(records, { recursive: true });
  const pin = JSON.parse(readFileSync(join(VM_FOLDER, "k3s.json"), "utf8")) as K3sPin;
  const record: Mutable<K3sRecord> & { boots: K3sBoot[]; runs: K3sPowerOff[] } = { format: K3S_FORMAT, k3s: pin.version, kubernetes: null, boots: [], readyMs: null, hold: null, runs: [], error: null };
  const write = (): void => writeFileSync(join(records, "k3s.json"), `${JSON.stringify(record, null, 2)}\n`);
  write();
  try {
    const binary = join(out, "k3s");
    mustRun("curl", ["-fsSL", "--retry", "3", "-o", binary, k3sUrl(pin.version)]);
    mustRun("sha256sum", ["-c", "-"], { input: `${pin.sha256}  ${binary}\n` });
    for (const node of [SERVER, AGENT]) mustRun("qemu-img", ["create", "-q", "-f", "qcow2", "-b", join(out, "root.img"), "-F", "raw", join(out, node.drive)]);
    // the server listens on the link, thus it starts first
    record.boots.push(await boot(out, SERVER));
    write();
    record.boots.push(await boot(out, AGENT));
    write();
    const token = randomBytes(24).toString("hex");
    await install(out, SERVER, "server", binary, token);
    await install(out, AGENT, "agent", binary, token);
    const started = Date.now();
    mustRun("ssh", remote(out, SERVER, "systemctl start --no-block k3s"));
    mustRun("ssh", remote(out, AGENT, "systemctl start --no-block k3s-agent"));
    const kubeconfig = await until(READY_LIMIT_MS, 1_000, () => Promise.resolve(remoteOutput(out, SERVER, "test -s /etc/rancher/k3s/k3s.yaml && cat /etc/rancher/k3s/k3s.yaml")));
    if (kubeconfig === null) throw new Error(`the server wrote no k3s.yaml in ${READY_LIMIT_MS / 1000} s`);
    const api = apiOf(kubeconfig);
    const ready = await until(READY_LIMIT_MS - (Date.now() - started), 1_000, async () => {
      const nodes = await Promise.all([nodeView(api, "server"), nodeView(api, "agent")]);
      return nodes.every((node) => node.ready === "True") ? Date.now() : null;
    });
    if (ready === null) throw new Error(`the two nodes were not Ready in ${READY_LIMIT_MS / 1000} s`);
    record.readyMs = ready - started;
    record.kubernetes = ((await api.get("/version")) as { readonly gitVersion: string }).gitVersion;
    process.stdout.write(`k3s ${pin.version}, Kubernetes ${record.kubernetes}: the two nodes Ready in ${(record.readyMs / 1000).toFixed(1)} s\n`);
    write();
    mustRun("ssh", remote(out, SERVER, "k3s kubectl apply -f -"), { input: JSON.stringify(K3S_WORKLOAD) });
    const pod = await until(RETURN_LIMIT_MS, 1_000, async () => ((await podView(api))?.ready === true && sandboxOf(out) !== "" ? true : null));
    if (pod === null) throw new Error(`the pod of the workload was not ready on the agent in ${RETURN_LIMIT_MS / 1000} s`);
    // the control: no fault, and no change of the Ready condition of a node
    const first = await Promise.all([nodeView(api, "server"), nodeView(api, "agent")]);
    const holdStart = Date.now();
    let polls = 0;
    let changes = 0;
    while (Date.now() - holdStart < HOLD_MS) {
      await sleep(1_000);
      const now = await Promise.all([nodeView(api, "server"), nodeView(api, "agent")]);
      polls += 1;
      if (now.some((node, index) => node.ready !== "True" || node.since !== first[index]?.since)) changes += 1;
    }
    record.hold = { ms: Date.now() - holdStart, polls, changes };
    process.stdout.write(`hold: ${(record.hold.ms / 1000).toFixed(1)} s, ${polls} polls, ${changes} changes\n`);
    write();
    for (let index = 0; index < count; index += 1) {
      const run: Mutable<K3sPowerOff> = { index, void: null, killedAt: null, lastReadyAt: null, unknownAt: null, transition: null, bootMs: null, readyAt: null, before: null, after: null };
      record.runs.push(run);
      try {
        await powerOff(out, api, run);
      } finally {
        write();
      }
      process.stdout.write(
        `power-off ${index}: ${run.void ?? `Unknown after ${seconds(run.killedAt, run.unknownAt)} (last Ready ${seconds(run.killedAt, run.lastReadyAt)}), Ready again ${seconds(run.killedAt, run.readyAt)}, sandbox ${run.before?.sandbox.slice(0, 12) ?? "none"} to ${run.after?.sandbox.slice(0, 12) ?? "none"}, restarts ${String(run.before?.restarts)} to ${String(run.after?.restarts)}`}\n`,
      );
    }
    return 0;
  } catch (error) {
    record.error = error instanceof Error ? error.message : String(error);
    diagnose(out);
    throw error;
  } finally {
    write();
    await kill(out, AGENT);
    await kill(out, SERVER);
  }
};

const main = async (args: readonly string[]): Promise<number> => {
  const [command, out, count] = args;
  if (command !== "arm" || out === undefined || count === undefined) throw new Error("the command is: arm <folder of the tier> <count of power-offs>");
  const runs = Number(count);
  if (!Number.isSafeInteger(runs) || runs < 1) throw new Error(`the count of power-offs is a positive integer, not ${count}`);
  return runArm(out, runs);
};

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(
    (status) => process.exit(status),
    (error: unknown) => {
      process.stdout.write(`::error::${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    },
  );
}
