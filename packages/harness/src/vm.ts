import { spawn, spawnSync, type ChildProcess, type StdioOptions } from "node:child_process";
import { closeSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, constants as osConstants, release, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runVmFaults } from "./vm-faults.ts";
import { runVmGroup, type VmMember } from "./vm-group.ts";
import { VM_NIC_MACS, VM_STORE_MIB, runVmHost, type VmHostGuest } from "./vm-host.ts";
import { switchFaults, switchMoves, switchSocket } from "./vm-switch.ts";

/**
 * This file operates the VM tier of layer E4 (SYS-81, docs/S7.md). QEMU boots a pinned kernel with no
 * boot loader, thus the kernel of a guest is independent of the runner.
 *
 * The workflow `vm.yml` starts this file with Node, and Node removes the types. Two commands operate
 * before the install, thus this file imports only the modules of Node and `vm-faults.ts`, `vm-group.ts`, `vm-host.ts` and
 * `vm-switch.ts`, which do the same.
 *
 * The command `kernel` builds bzImage and its configuration. The command `root` builds the disk from
 * the Dockerfile of the folder `vm`. The command `arm` operates the cells on the runner or in the
 * guest, and keeps their records. The command `guest-cells` is the side of `arm` in the guest. After the cells,
 * the first arm `e4` applies the faults of `vm-faults.ts`: a step of the clock, a failed fsync and a power-off.
 * Then it stops that guest and applies the faults of `vm-group.ts` to one member of a group in two new guests. At the
 * end, it tests the NIC, the store and the shared fate of a host in three new guests (`vm-host.ts`).
 *
 * The command `run` operates one command of another repository in the guest (SYS-136). It copies a
 * folder of the runner into the guest, and the output of the command comes back. The command
 * `guest-run` is the side of `run` in the guest.
 *
 * A guest is data (`Guest`): the Dockerfile of its disk, the source of its kernel and the command that tells when it is
 * ready. The command `root` takes the name of a guest and writes it beside the disk, and each boot reads it there.
 *
 * This tier boots one guest at a time, and it holds the whole lab. A fault that needs a second kernel adds a
 * second node, on its own overlay of the disk (`GuestNode`). The k3s rung (`k3s.ts`) has two nodes.
 */

const REPOSITORY = fileURLToPath(new URL("../../../", import.meta.url));
const VM_FOLDER = join(REPOSITORY, "packages/harness/vm");
const GUEST_PORT = 2222;
const GUEST_MEMORY = "12G";
/** This limit is the time that a guest gets to be ready. */
export const BOOT_LIMIT_MS = 180_000;
const BOOT_POLL_MS = 2_000;
/** The command `root` writes the name of the guest of the disk to this file of the folder of the tier. */
const GUEST_FILE = "guest";
const INITRD = "initrd.img";
const POWEROFF_LIMIT_MS = 60_000;
/** A QEMU process ends in this time after its SIGKILL. */
const CUT_LIMIT_MS = 10_000;
/** The side of the faults in the guest. */
const FAULTS_GUEST = "/lab/packages/harness/vm/faults-guest.ts";
/** This file is the side of the two guests of the faults of a group. */
const GROUP_GUEST = "/lab/packages/harness/vm/group-guest.ts";
/** This file is the side of the three guests of the parts of a host. */
const HOST_GUEST = "/lab/packages/harness/vm/host-guest.ts";
/** This file is the process of the switch between the NICs of one guest. */
const SWITCH_PROGRAM = fileURLToPath(new URL("vm-switch.ts", import.meta.url));
/** The process of the store and the process of the switch make their sockets in this time after their start. */
const SOCKET_LIMIT_MS = 10_000;
/** The install of the folder of a run gets this time, before the time limit of its argv starts. */
const INSTALL_LIMIT_MS = 900_000;
/** The guest copies the folder of a run to this folder, and the argv starts in it. */
export const GUEST_WORK = "/work";
/** The argv of a run writes its output to this folder. The folder comes back to the runner, also after a failure. */
export const GUEST_OUT = "/out";
/** A run that passes its time limit gives this exit code, as `timeout` of coreutils does. */
export const LIMIT_STATUS = 124;
/** At the time limit, the processes of a run get SIGTERM. After this time, the processes that remain get SIGKILL. */
export const GRACE_MS = 10_000;
/** The cells workflow gives the runner this size of the conntrack table, thus each layer has one size. */
const KERNEL_LINE = "console=ttyS0 root=/dev/vda rw net.ifnames=0 panic=1 nf_conntrack.hashsize=16384";

/** One guest as data: what its disk holds, where its kernel comes from, and when it is ready. */
export interface Guest {
  readonly name: string;
  /** This text is a Dockerfile of the folder `vm`. Its first image has a digest, thus the disk starts from pinned bytes. */
  readonly dockerfile: string;
  /**
   * `source` is the kernel of the command `kernel`, pinned in `linux.json`. `disk` is the kernel that the packages of the
   * disk install in `/boot`, with its initrd. A distribution with its own kernel takes `disk`.
   */
  readonly kernel: "source" | "disk";
  /** The guest is ready when this argv gives status 0 in it. */
  readonly ready: Command;
  /** This address is the one that the name of the guest has in its file `hosts`. The default is the loopback. */
  readonly address?: string;
}

/** The guest of the cells: the kernel of `linux.json`, and the Docker version of the runner. */
export const LAB_GUEST: Guest = { name: "lab", dockerfile: "Dockerfile", kernel: "source", ready: ["docker", "info"] };

/**
 * This guest operates Proxmox VE and its API, on the kernel of its packages. Its cluster file system refuses a node
 * whose name has a loopback address. Thus the name has the address of `vm/lab-net.service`.
 */
export const PROXMOX_GUEST: Guest = {
  name: "proxmox",
  dockerfile: "Dockerfile.proxmox",
  kernel: "disk",
  ready: ["curl", "-fsSk", "-o", "/dev/null", "https://127.0.0.1:8006/"],
  address: "10.0.2.15",
};

/** The guests of this tier. A new guest is one more value here, with its Dockerfile. */
export const GUESTS: readonly Guest[] = [LAB_GUEST, PROXMOX_GUEST];

/** This function gives the text of the file `hosts` of a guest. */
export const hostsOf = ({ address }: Guest): string => (address === undefined ? "127.0.0.1 localhost guest\n" : `127.0.0.1 localhost\n${address} guest\n`);

/** This function gives the guest with a name. An error names the guests of this tier. */
export const guestOf = (name: string, guests: readonly Guest[] = GUESTS): Guest => {
  const guest = guests.find((each) => each.name === name);
  if (guest === undefined) throw new Error(`no guest ${name}: the guests are ${guests.map((each) => each.name).join(", ")}`);
  return guest;
};

/** The release of a kernel in the folder `/boot` of a disk, and the names of its files in that folder. */
export interface DiskKernel {
  readonly release: string;
  readonly image: string;
  readonly initrd: string;
  readonly config: string;
}

/**
 * This function gives the kernel of a disk from the names of the files in its folder `/boot`. The disk must hold one
 * kernel: with two, the boot loader chooses one, and a guest of this tier has no boot loader. The drivers of the disk of
 * a distribution are modules, thus the initrd must be there. The configuration gives the HZ to each cell.
 */
export const diskKernelOf = (files: readonly string[]): DiskKernel => {
  const releases = files.filter((file) => file.startsWith("vmlinuz-")).map((file) => file.slice("vmlinuz-".length));
  const [kernel, ...others] = releases;
  if (kernel === undefined) throw new Error("the disk has no kernel in /boot");
  if (others.length > 0) throw new Error(`the disk has more than one kernel in /boot: ${releases.join(", ")}`);
  const found = { release: kernel, image: `vmlinuz-${kernel}`, initrd: `initrd.img-${kernel}`, config: `config-${kernel}` };
  for (const file of [found.initrd, found.config]) if (!files.includes(file)) throw new Error(`the disk has no ${file} in /boot`);
  return found;
};

/** The format of the boot record of an arm in a guest. The gate of the tier reads it (`vm-tier.ts`). */
export const VM_BOOT_FORMAT: VmBoot["format"] = "harness-vm-boot/1";

/** The boot record of an arm in a guest. The command `arm` writes it before the cells start. */
export interface VmBoot {
  readonly format: "harness-vm-boot/1";
  /** This number is the time from the start of QEMU to the first reply of Docker in the guest, in milliseconds. */
  readonly ms: number;
  /** This text is the release of the kernel of the guest, as `uname -r` gives it. */
  readonly kernel: string;
}

/** This function gives the file of the boot record of an arm, beside the folder of its cell records. */
export const bootFileOf = (records: string, name: string): string => join(records, `${name}.boot.json`);

const FAULTS_END = ".faults.json";

/** The first arm `e4` of a run writes the record of the faults to this file, beside its boot record. */
export const faultsFileOf = (records: string, name: string): string => join(records, `${name}${FAULTS_END}`);

/** The same arm writes the record of the faults of a group to this file. */
export const groupFileOf = (records: string, name: string): string => join(records, `${name}.group.json`);

/** The same arm writes the record of the parts of a host to this file. */
export const hostFileOf = (records: string, name: string): string => join(records, `${name}.host.json`);

/** This function gives the address of the source of a kernel. */
export const kernelUrl = (version: string): string => `https://cdn.kernel.org/pub/linux/kernel/v${version.split(".")[0]}.x/linux-${version}.tar.xz`;

/** One kernel of the file `vm/linux.json`: its version and the checksum of its source. */
export interface KernelPin {
  readonly version: string;
  readonly sha256: string;
  /** Each text is an option of `vm/kernel.config` that the source of this version does not have. The build leaves it out. */
  readonly without?: readonly string[];
}

/** The kernels of the guests. The first pin is the kernel of the gate, and a dispatch can take one of the others. */
export interface KernelPins extends KernelPin {
  readonly others: readonly KernelPin[];
}

/** This function gives the pin of a version. An empty version is the kernel of the gate. An error names the versions of the file. */
export const kernelPinOf = (pins: KernelPins, version: string = ""): KernelPin => {
  const all: readonly KernelPin[] = [pins, ...pins.others];
  const pin = all.find((each) => each.version === (version || pins.version));
  if (pin === undefined) throw new Error(`no kernel ${version} in linux.json: the kernels are ${all.map((each) => each.version).join(", ")}`);
  return pin;
};

/** This function gives the lines that go over the default configuration: each option of the version, and the HZ of the input. */
export const fragmentOf = (options: string, hz: string, without: readonly string[] = []): readonly string[] => [
  ...options.split(/\r?\n/).filter((line) => line.startsWith("CONFIG_") && !without.includes(line.split("=")[0] as string)),
  `CONFIG_HZ_${hz}=y`,
];

/**
 * This function gives the lines of the fragment that are not in the final configuration. An option
 * leaves the configuration if an option that it depends on is off, and the build does not say so.
 */
export const missingOptions = (fragment: readonly string[], config: string): readonly string[] => {
  const lines = new Set(config.split(/\r?\n/));
  return fragment.filter((line) => !lines.has(line));
};

/** This function gives `CONFIG_HZ` from the configuration of a kernel, or null if the file has no value. */
export const hzOf = (config: string): string | null => /^CONFIG_HZ=(\d+)$/m.exec(config)?.[1] ?? null;

/**
 * The second network of a guest: a link of QEMU to the link of one other guest, with no root on the runner. The two
 * QEMU processes join on a TCP port of the runner, and the frames of the two NICs go on that connection.
 */
export interface GuestLink {
  /** `listen` waits for the other guest on the port, and `connect` joins it. Start the listener first. */
  readonly mode: "listen" | "connect";
  readonly port: number;
  /** This text is the MAC address of the NIC. QEMU gives the same default address to the first NIC of each process. */
  readonly mac: string;
}

/** One guest of QEMU: its name, its files in the folder of the tier, its memory and its networks. */
export interface GuestNode {
  readonly name: string;
  /** This text is the file of the disk of the guest, an overlay of `root.img`. */
  readonly drive: string;
  /** This text is the file of the initrd. A guest with the kernel of `linux.json` has none. */
  readonly initrd?: string;
  /** This text is the file of the serial console. */
  readonly console: string;
  /** This text is the file of the process ID of QEMU. A power-off of the guest sends SIGKILL to that process. */
  readonly pid: string;
  readonly memory: string;
  /** This port of the runner goes to port 22 of the guest. */
  readonly sshPort: number;
  /** Each pair is a port of the runner and the port of the guest that it goes to. */
  readonly forwards?: readonly (readonly [number, number])[];
  readonly link?: GuestLink;
  /** This text is the machine of QEMU. With no value, QEMU gives its default, which has no PCI Express. */
  readonly machine?: string;
  /** This text goes to the end of the line of the kernel. */
  readonly kernelLine?: string;
  /** This text is the socket of a store in the folder of the tier. The guest has the store as `/dev/vdb`. */
  readonly store?: string;
  /** Each word is one port of the switch of the tier (`vm-switch.ts`), and the network `port-<word>` of QEMU. */
  readonly ports?: readonly string[];
  /** These words are more arguments of QEMU, after the networks. */
  readonly devices?: readonly string[];
}

/** The one guest of the VM tier. Its argv is the argv of the tier before a guest had a second network. */
export const NODE0: GuestNode = { name: "node0", drive: "node0.qcow2", console: "console.log", pid: "qemu.pid", memory: GUEST_MEMORY, sshPort: GUEST_PORT };

/** This function gives the node that boots a guest of the VM tier. A kernel from the disk needs its initrd. */
export const nodeOf = (guest: Guest, node: GuestNode = NODE0): GuestNode => (guest.kernel === "disk" ? { ...node, initrd: INITRD } : node);

/** Two guests on one runner have these CPUs and this memory each. */
export const LINKED_CPUS = 2;
const LINKED_MEMORY = "5G";

/** This function gives one of two guests on a link. The files of the guest have its name. */
export const linkedNode = (name: string, sshPort: number, link: GuestLink, forwards?: GuestNode["forwards"]): GuestNode => ({
  name,
  drive: `${name}.qcow2`,
  console: `${name}.console.log`,
  pid: `${name}.pid`,
  memory: LINKED_MEMORY,
  sshPort,
  ...(forwards === undefined ? {} : { forwards }),
  link,
});

const GROUP_PORT = 47_002;

/** The two guests of the faults of a group. The guest `base` listens on the link, because it boots first and stays up. */
export const GROUP_NODES: Readonly<Record<VmMember, GuestNode>> = {
  base: linkedNode("base", 2225, { mode: "listen", port: GROUP_PORT, mac: "52:54:00:00:02:01" }),
  fault: linkedNode("fault", 2226, { mode: "connect", port: GROUP_PORT, mac: "52:54:00:00:02:02" }),
};

/** The socket of the store of the parts of a host, in the folder of the tier. */
export const STORE_SOCKET = "store.sock";

const HOST_PORT = 47_003;

/**
 * The guest with the card. One switch joins the card with SR-IOV, the standby and the peer (`vm-switch.ts`). The standby
 * and the virtual function have one MAC address, thus the switch must learn the new port of that address at each failover.
 */
const nicNode: GuestNode = {
  name: "nic",
  drive: "nic.qcow2",
  console: "nic.console.log",
  pid: "nic.pid",
  memory: LINKED_MEMORY,
  sshPort: 2227,
  machine: "q35",
  // the firmware reserves no memory for the functions that Linux makes later
  kernelLine: "pci=realloc",
  ports: ["card", "standby", "peer"],
  devices: [
    ...["-device", "pcie-root-port,id=slot1,chassis=1,slot=1", "-device", `igb,bus=slot1,netdev=port-card,mac=${VM_NIC_MACS.card}`],
    ...["-device", `virtio-net-pci,id=standby,netdev=port-standby,mac=${VM_NIC_MACS.failover},failover=on`],
    ...["-device", `virtio-net-pci,netdev=port-peer,mac=${VM_NIC_MACS.peer}`],
  ],
};

/** The three guests of the parts of a host. The guests `base` and `fault` have the store as their second disk. */
export const HOST_NODES: Readonly<Record<VmHostGuest, GuestNode>> = {
  nic: nicNode,
  base: { ...linkedNode("host-base", 2228, { mode: "listen", port: HOST_PORT, mac: "52:54:00:00:04:01" }), store: STORE_SOCKET },
  fault: { ...linkedNode("host-fault", 2229, { mode: "connect", port: HOST_PORT, mac: "52:54:00:00:04:02" }), store: STORE_SOCKET },
};

/** This function gives the argv of the store: one process that gives one file to two guests, with no cache of its own. */
export const storeArgs = (out: string): readonly string[] => ["-t", "-e", "2", "-f", "raw", "--cache=none", "-k", join(out, STORE_SOCKET), join(out, "store.img")];

const linkArgs = (link: GuestLink | undefined): readonly string[] =>
  link === undefined ? [] : ["-netdev", `socket,id=net1,${link.mode}=127.0.0.1:${link.port}`, "-device", `virtio-net-pci,netdev=net1,mac=${link.mac}`];

/** This function gives the argv of QEMU for one guest. With no node, it gives the one guest of the VM tier. */
export const qemuArgs = (out: string, cpus: number, node: GuestNode = NODE0): readonly string[] => [
  "-name",
  node.name,
  ...(node.machine === undefined ? [] : ["-machine", node.machine]),
  "-enable-kvm",
  "-cpu",
  "host",
  "-smp",
  String(cpus),
  "-m",
  node.memory,
  "-display",
  "none",
  "-kernel",
  join(out, "bzImage"),
  ...(node.initrd === undefined ? [] : ["-initrd", join(out, node.initrd)]),
  "-append",
  node.kernelLine === undefined ? KERNEL_LINE : `${KERNEL_LINE} ${node.kernelLine}`,
  "-drive",
  `file=${join(out, node.drive)},if=virtio,format=qcow2,cache=none`,
  ...(node.store === undefined ? [] : ["-drive", `file=nbd+unix:///?socket=${join(out, node.store)},if=virtio,format=raw,cache=none`]),
  "-netdev",
  `user,id=net0,${[[node.sshPort, 22] as const, ...(node.forwards ?? [])].map(([from, to]) => `hostfwd=tcp:127.0.0.1:${from}-:${to}`).join(",")}`,
  "-device",
  "virtio-net-pci,netdev=net0",
  ...linkArgs(node.link),
  // QEMU connects to each port one time, thus the switch starts first
  ...(node.ports ?? []).flatMap((port) => ["-netdev", `stream,id=port-${port},server=off,addr.type=unix,addr.path=${switchSocket(out, port)}`]),
  ...(node.devices ?? []),
  "-serial",
  `file:${join(out, node.console)}`,
  "-pidfile",
  join(out, node.pid),
  "-daemonize",
];

/** This function gives the argv of ssh for one command in the guest. With no port, it gives the one guest of the VM tier. */
export const sshArgs = (out: string, remote: readonly string[], port: number = GUEST_PORT): readonly string[] => [
  "-q",
  "-i",
  join(out, "key"),
  "-p",
  String(port),
  "-o",
  "StrictHostKeyChecking=no",
  "-o",
  "UserKnownHostsFile=/dev/null",
  "-o",
  "ConnectTimeout=5",
  "-o",
  "ServerAliveInterval=30",
  "root@127.0.0.1",
  ...remote,
];

/** The inputs of the cells in a guest. They go on the standard input of ssh, thus no shell reads them. */
export interface GuestCells {
  readonly only: string;
  readonly out: string;
  /** This text is the host of the runner, for `LAB_RUNNER`. */
  readonly runner: string;
}

/**
 * This function gives the environment of the cells. Rule 3 of docs/S7.md pairs the runner and a guest,
 * thus they have this one form.
 */
export const cellsEnv = (only: string, out: string, hz: string, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
  ...base,
  CELLS: "1",
  CELLS_ONLY: only,
  CELLS_SHARD: "0/1",
  CELLS_OUT: out,
  CELLS_HZ: hz,
});

/** A command with its arguments, for one side of a pipe. */
export type Command = readonly [string, ...string[]];

/** The inputs of a run in a guest. They go on the standard input of ssh, thus no shell reads them. */
export interface GuestRun {
  readonly argv: Command;
  readonly limitMs: number;
}

/**
 * This type tells why a run ended. `exit` and `signal` are the end of the argv. `limit` is the
 * time limit. `error` is an argv that did not start. `install` is a failed install of the folder.
 */
export type RunEnded = "exit" | "signal" | "limit" | "error" | "install";

/** The end of a run: why it ended, and its exit code. */
export interface RunEnd {
  readonly ended: RunEnded;
  readonly status: number;
}

/** The record of a run. The guest writes it to the file `run.json` of `GUEST_OUT`. */
export interface RunRecord extends RunEnd {
  readonly argv: Command;
  /** This text is the release of the kernel of the guest, thus the record shows where the argv operated. */
  readonly kernel: string;
  /** This number is the time of the install of the folder, in milliseconds. */
  readonly installMs: number;
  /** This number is the time of the argv, in milliseconds. */
  readonly ms: number;
}

/** This function reads the argv of a run from its JSON text. The argv is a list of one string or more. */
export const argvOf = (text: string): Command => {
  const value: unknown = JSON.parse(text);
  if (!Array.isArray(value) || value.length === 0 || !value.every((each) => typeof each === "string")) {
    throw new Error("the argv of a run is a JSON list of strings, with one string or more");
  }
  return value as unknown as Command;
};

/** This function reads the time limit of a run, in seconds, and gives it in milliseconds. */
export const limitOf = (text: string): number => {
  const seconds = Number(text);
  if (!Number.isSafeInteger(seconds) || seconds < 1) throw new Error(`the time limit of a run is a count of seconds, not ${text}`);
  return seconds * 1000;
};

/** This function gives the argv of the install of a folder from its lockfile, or null if the folder has no lockfile. */
export const installArgs = (files: readonly string[]): Command | null => {
  if (files.includes("pnpm-lock.yaml")) return ["pnpm", "install", "--frozen-lockfile"];
  if (files.includes("package-lock.json")) return ["npm", "ci"];
  return null;
};

/** This function gives the end of a run from the exit of its argv, with the codes of a shell for a signal. */
export const endOf = (code: number | null, signal: NodeJS.Signals | null, limited: boolean): RunEnd => {
  if (limited) return { ended: "limit", status: LIMIT_STATUS };
  if (signal !== null) return { ended: "signal", status: 128 + (osConstants.signals[signal] ?? 0) };
  return { ended: "exit", status: code ?? 1 };
};

/** This function gives the end of an argv that did not start, with the codes of a shell: 127 for a missing file. */
export const startErrorOf = (error: NodeJS.ErrnoException): RunEnd => ({ ended: "error", status: error.code === "ENOENT" ? 127 : 126 });

/**
 * This function gives the failure of one side of a pipe when it ends, or `undefined` for no failure. The pipe
 * does not stop a child or send it a message, thus an `error` event means that the child did not start.
 * A source that ends by SIGPIPE is not a failure, because the sink ended first and names its own failure.
 */
const sideEnded = (child: ChildProcess, name: string, side: "source" | "sink"): Promise<string | undefined> =>
  new Promise((resolve) => {
    child.once("error", (error) => resolve(`${name} did not start: ${error.message}`));
    child.once("close", (code, signal) => {
      if (code === 0 || (side === "source" && signal === "SIGPIPE")) resolve(undefined);
      else resolve(code === null ? `${name} ended by ${String(signal)}` : `${name} gave status ${String(code)}`);
    });
  });

/**
 * This function gives the two ends of a FIFO, a pipe of the kernel. The stdio pipes of Node are pairs of
 * sockets. A write to a socket fails with ECONNRESET, not SIGPIPE, after its reader closes with bytes in its
 * queue. Thus `yes` gives status 1 there. The writer of a FIFO gets SIGPIPE, as in a shell.
 *
 * Linux and macOS open a FIFO in the mode O_RDWR with no wait. That end is a writer while the read end
 * opens, and the read end is a reader while the write end opens. The FIFO has no name after this function.
 */
const kernelPipe = (): { readonly read: number; readonly write: number } => {
  const folder = mkdtempSync(join(tmpdir(), "harness-pipe-"));
  try {
    const fifo = join(folder, "pipe");
    const made = spawnSync("mkfifo", [fifo], { stdio: "ignore" });
    if (made.status !== 0) throw new Error(`mkfifo gave status ${String(made.status)}: ${made.error?.message ?? "no error"}`);
    const hold = openSync(fifo, constants.O_RDWR);
    try {
      const read = openSync(fifo, constants.O_RDONLY);
      try {
        return { read, write: openSync(fifo, constants.O_WRONLY) };
      } catch (error) {
        closeSync(read);
        throw error;
      }
    } finally {
      closeSync(hold);
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
};

/**
 * This function starts the two sides of a pipe. Each side has its own copy of its end, and the parent
 * closes its copies. A copy in the parent keeps the pipe open after a side ends. Windows has no FIFO
 * and no SIGPIPE, thus there the sink reads the stdio pipe of the source.
 */
const startSides = (from: Command, to: Command): readonly [ChildProcess, ChildProcess] => {
  const [fromFile, ...fromArgs] = from;
  const [toFile, ...toArgs] = to;
  if (process.platform === "win32") {
    const source = spawn(fromFile, fromArgs, { stdio: ["ignore", "pipe", "inherit"] });
    const sink = spawn(toFile, toArgs, { stdio: [source.stdout, "inherit", "inherit"] });
    source.stdout.destroy();
    return [source, sink];
  }
  const pipe = kernelPipe();
  try {
    const source = spawn(fromFile, fromArgs, { stdio: ["ignore", pipe.write, "inherit"] });
    return [source, spawn(toFile, toArgs, { stdio: [pipe.read, "inherit", "inherit"] })];
  } finally {
    closeSync(pipe.read);
    closeSync(pipe.write);
  }
};

/**
 * This function pipes the output of one command to the input of another, as a shell pipe does. The pipe
 * is a FIFO, and the parent keeps no end of it. Thus a sink that ends early stops the source with SIGPIPE,
 * as in a shell. The promise settles after both commands end, thus no process stays after it. It rejects
 * with each failure, also a failure of the source, which a shell pipe does not say.
 */
export const pipeTo = async (from: Command, to: Command): Promise<void> => {
  const [source, sink] = startSides(from, to);
  const failures = await Promise.all([sideEnded(source, from[0], "source"), sideEnded(sink, to[0], "sink")]);
  const failed = failures.filter((failure) => failure !== undefined);
  if (failed.length > 0) throw new Error(failed.join(", and "));
};

/** The options of a command on the runner. */
export interface StepOptions {
  readonly cwd?: string;
  readonly input?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** This option hides the output. */
  readonly quiet?: boolean;
  /** This option hides the output and the errors. */
  readonly silent?: boolean;
}

/** This function operates a command and gives its exit code. A command that did not start gives 1. */
export const statusOf = (file: string, args: readonly string[], options: StepOptions = {}): number => {
  const hideOutput = options.quiet === true || options.silent === true;
  const stdio: StdioOptions = [options.input === undefined ? "ignore" : "pipe", hideOutput ? "ignore" : "inherit", options.silent === true ? "ignore" : "inherit"];
  return spawnSync(file, args, { cwd: options.cwd, input: options.input, env: options.env, stdio }).status ?? 1;
};

/** This function operates a command, and throws when its exit code is not 0. */
export const mustRun = (file: string, args: readonly string[], options: StepOptions = {}): void => {
  const status = statusOf(file, args, options);
  if (status !== 0) throw new Error(`${file} ${args[0] ?? ""} gave status ${status}`);
};

/** This function operates a command and gives its output with no white space at the two ends. */
export const outputOf = (file: string, args: readonly string[], cwd?: string): string => {
  const result = spawnSync(file, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  if (result.status !== 0) throw new Error(`${file} ${args[0] ?? ""} gave status ${String(result.status)}`);
  return result.stdout.trim();
};

const buildKernel = (out: string, version: string, sum: string, hz: string): void => {
  const pin = kernelPinOf(JSON.parse(readFileSync(join(VM_FOLDER, "linux.json"), "utf8")) as KernelPins, version);
  const source = mkdtempSync(join(tmpdir(), "linux-"));
  const archive = join(source, "linux.tar.xz");
  mustRun("curl", ["-fsSL", "-o", archive, kernelUrl(version)]);
  mustRun("sha256sum", ["-c", "-"], { input: `${sum}  ${archive}\n` });
  mustRun("tar", ["-xf", archive, "-C", source, "--strip-components=1"]);
  rmSync(archive);
  const fragment = fragmentOf(readFileSync(join(VM_FOLDER, "kernel.config"), "utf8"), hz, pin.without);
  writeFileSync(join(source, "fragment"), `${fragment.join("\n")}\n`);
  mustRun("make", ["-s", "defconfig", "kvm_guest.config"], { cwd: source });
  mustRun(join(source, "scripts/kconfig/merge_config.sh"), ["-m", ".config", "fragment"], { cwd: source });
  mustRun("make", ["-s", "olddefconfig"], { cwd: source });
  // stop before the build, which takes minutes
  const missing = missingOptions(fragment, readFileSync(join(source, ".config"), "utf8"));
  if (missing.length > 0) throw new Error(`these options are not in the final configuration: ${missing.join(" ")}`);
  mustRun("make", ["-s", `-j${availableParallelism()}`, "bzImage"], { cwd: source });
  mkdirSync(out, { recursive: true });
  copyFileSync(join(source, "arch/x86/boot/bzImage"), join(out, "bzImage"));
  copyFileSync(join(source, ".config"), join(out, "config"));
  writeFileSync(join(out, "release"), `${outputOf("make", ["-s", "kernelrelease"], source)}\n`);
  rmSync(source, { recursive: true, force: true });
};

/** This function copies the kernel of a disk from its tree to the folder of the tier, under the names of a built kernel. */
const takeDiskKernel = (out: string, tree: string): void => {
  const boot = join(tree, "boot");
  // the initrd of a distribution is for root only
  const found = diskKernelOf(outputOf("sudo", ["ls", "-1", boot]).split("\n"));
  const owner = [outputOf("id", ["-u"]), outputOf("id", ["-g"])] as const;
  for (const [from, to] of [[found.image, "bzImage"], [found.initrd, INITRD], [found.config, "config"]] as const) {
    mustRun("sudo", ["install", "-m", "644", "-o", owner[0], "-g", owner[1], join(boot, from), join(out, to)]);
  }
  writeFileSync(join(out, "release"), `${found.release}\n`);
};

const buildDisk = async (out: string, guest: Guest): Promise<void> => {
  const tree = join(out, "tree");
  const asRoot = (path: string, text: string): void => mustRun("sudo", ["tee", path], { input: text, quiet: true });
  mustRun("docker", ["build", "-q", "-f", join(VM_FOLDER, guest.dockerfile), "-t", "lab-guest", REPOSITORY], { quiet: true });
  mustRun("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(out, "key")]);
  const container = outputOf("docker", ["create", "lab-guest"]);
  mustRun("sudo", ["mkdir", "-p", tree]);
  await pipeTo(["docker", "export", container], ["sudo", "tar", "-xf", "-", "-C", tree]);
  mustRun("docker", ["rm", container], { quiet: true });
  if (guest.kernel === "disk") takeDiskKernel(out, tree);
  const kernel = readFileSync(join(out, "release"), "utf8").trim();
  // `readHost` and `runCells` read the HZ from this file, as on the runner
  mustRun("sudo", ["install", "-D", "-m", "644", join(out, "config"), join(tree, `boot/config-${kernel}`)]);
  mustRun("sudo", ["install", "-D", "-m", "600", join(out, "key.pub"), join(tree, "root/.ssh/authorized_keys")]);
  // an export has empty copies of these files, because Docker mounts them in a container
  asRoot(join(tree, "etc/resolv.conf"), "nameserver 10.0.2.3\n");
  asRoot(join(tree, "etc/hostname"), "guest\n");
  asRoot(join(tree, "etc/hosts"), hostsOf(guest));
  mustRun("sudo", ["mkdir", "-p", join(tree, "out")]);
  mustRun("sudo", ["mkfs.ext4", "-q", "-F", "-L", "root", "-d", tree, join(out, "root.img"), "40G"]);
  mustRun("sudo", ["chown", `${outputOf("id", ["-u"])}:${outputOf("id", ["-g"])}`, join(out, "root.img")]);
  mustRun("sudo", ["rm", "-rf", tree]);
  // the runner has approximately 14 GB of disk: the image is in root.img, and each arm of the host needs that space
  mustRun("docker", ["image", "rm", "-f", "lab-guest"], { quiet: true });
  mustRun("docker", ["builder", "prune", "-af"], { quiet: true });
  mustRun("qemu-img", ["create", "-q", "-f", "qcow2", "-b", join(out, "root.img"), "-F", "raw", join(out, "node0.qcow2")]);
  writeFileSync(join(out, GUEST_FILE), `${guest.name}\n`);
};

/** The end of the console that a failed boot shows, in lines. The boot of a guest with systemd and Proxmox VE has fewer lines. */
const CONSOLE_LINES = 600;

/**
 * This function gives the end of a console as plain text. A serial console has a carriage return in each line, and systemd
 * and the login write control sequences. A log of CI shows none of them, and an empty line tells nothing.
 */
export const consoleOf = (text: string, lines: number = CONSOLE_LINES): string =>
  text
    .replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[ -/]*[0-~])/g, "")
    .split(/[\r\n]+/)
    .filter((line) => line.trim() !== "")
    .slice(-lines)
    .join("\n");

const startGuest = async (out: string, node: GuestNode = NODE0, cpus: number = availableParallelism()): Promise<VmBoot> => {
  const guest = guestOf(readFileSync(join(out, GUEST_FILE), "utf8").trim());
  mustRun("qemu-system-x86_64", qemuArgs(out, cpus, nodeOf(guest, node)));
  const started = Date.now();
  // the time to the first ssh reply and to a ready guest is the boot time of this layer
  while (statusOf("ssh", sshArgs(out, guest.ready, node.sshPort), { silent: true }) !== 0) {
    if (Date.now() - started >= BOOT_LIMIT_MS) {
      const log = join(out, node.console);
      if (existsSync(log)) process.stdout.write(`${consoleOf(readFileSync(log, "utf8"))}\n`);
      // the two causes are apart: no network or no sshd, or a program of the guest that is not ready
      const replies = statusOf("ssh", sshArgs(out, ["systemctl", "list-jobs", "--no-pager"], node.sshPort)) === 0;
      throw new Error(`the guest ${guest.name} of ${node.name} was not ready in ${BOOT_LIMIT_MS / 1000} s, and its ssh ${replies ? "replies" : "does not reply"}: ${guest.ready.join(" ")}`);
    }
    await sleep(BOOT_POLL_MS);
  }
  const ms = Date.now() - started;
  const kernel = outputOf("ssh", sshArgs(out, ["uname", "-r"], node.sshPort));
  process.stdout.write(`boot of ${node.name}: ${Math.round(ms / 1000)} s to ${guest.ready.join(" ")}, kernel ${kernel}\n`);
  return { format: VM_BOOT_FORMAT, ms, kernel };
};

/** This function tells if a process with this ID exists. */
export const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** This function gives the ID of the QEMU process of a guest, or null when the guest has no process file. */
export const pidOf = (out: string, node: GuestNode): number | null => {
  const file = join(out, node.pid);
  return existsSync(file) ? Number(readFileSync(file, "utf8").trim()) : null;
};

/**
 * This function cuts the power of a guest: SIGKILL to its QEMU process, with no shutdown and no flush. The page cache
 * of the guest is lost. It returns after the end of the process, thus the disk is free for the next boot.
 */
export const cutPower = async (out: string, node: GuestNode = NODE0): Promise<void> => {
  const pid = pidOf(out, node);
  if (pid !== null && isAlive(pid)) {
    process.kill(pid, "SIGKILL");
    const end = Date.now() + CUT_LIMIT_MS;
    while (isAlive(pid) && Date.now() < end) await sleep(50);
  }
  rmSync(join(out, node.pid), { force: true });
};

const stopGuest = async (out: string): Promise<void> => {
  const file = join(out, "qemu.pid");
  if (!existsSync(file)) return;
  const pid = Number(readFileSync(file, "utf8").trim());
  statusOf("ssh", sshArgs(out, ["systemctl", "poweroff"]), { silent: true });
  const end = Date.now() + POWEROFF_LIMIT_MS;
  while (isAlive(pid)) {
    if (Date.now() >= end) {
      process.kill(pid);
      break;
    }
    await sleep(1_000);
  }
  rmSync(file, { force: true });
};

/** This function sends a signal to each process of a group. The group can be empty already. */
const signalGroup = (pid: number | undefined, signal: NodeJS.Signals): void => {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // the group has no process
  }
};

/**
 * This function operates an argv in its own process group, in a time limit. At the limit, the group gets
 * SIGTERM, and SIGKILL after `GRACE_MS`. At the end, each process of the group stops. A process that
 * keeps the output of ssh open thus does not keep ssh open.
 */
const runArgv = (argv: Command, limitMs: number, env: NodeJS.ProcessEnv): Promise<RunEnd> =>
  new Promise((resolve) => {
    const [file, ...args] = argv;
    const child = spawn(file, args, { cwd: GUEST_WORK, env, stdio: ["ignore", "inherit", "inherit"], detached: true });
    let limited = false;
    let done = false;
    let grace: NodeJS.Timeout | undefined;
    const finish = (end: RunEnd): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(grace);
      signalGroup(child.pid, "SIGKILL");
      resolve(end);
    };
    // the run awaits these timers, thus they keep the process alive
    const timer = setTimeout(() => {
      limited = true;
      signalGroup(child.pid, "SIGTERM");
      grace = setTimeout(() => signalGroup(child.pid, "SIGKILL"), GRACE_MS);
    }, limitMs);
    child.once("error", (error) => finish(startErrorOf(error)));
    child.once("exit", (code, signal) => finish(endOf(code, signal, limited)));
  });

/** This function is the side of `run` in the guest. It installs the folder, operates the argv and writes the record. */
const runInGuest = async (input: GuestRun): Promise<number> => {
  mkdirSync(GUEST_OUT, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env, CI: "true", VM_OUT: GUEST_OUT };
  const started = Date.now();
  const record = (end: RunEnd, installMs: number): number => {
    const value: RunRecord = { ...end, argv: input.argv, kernel: release(), installMs, ms: Date.now() - started - installMs };
    writeFileSync(join(GUEST_OUT, "run.json"), `${JSON.stringify(value, null, 2)}\n`);
    process.stdout.write(`run: ${end.ended}, status ${end.status}, kernel ${value.kernel}\n`);
    return end.status;
  };
  const install = installArgs(readdirSync(GUEST_WORK));
  if (install !== null) {
    const end = await runArgv(install, INSTALL_LIMIT_MS, env);
    if (end.ended !== "exit" || end.status !== 0) return record({ ended: "install", status: end.status === 0 ? 1 : end.status }, Date.now() - started);
  }
  const installMs = Date.now() - started;
  return record(await runArgv(input.argv, input.limitMs, env), installMs);
};

/**
 * This function boots the guest, copies a folder of the runner into it and operates one argv there.
 * The output folder of the guest comes back first, thus a failed run keeps what it wrote.
 */
const runCommand = async (out: string, folder: string, limitMs: number, output: string, argv: Command): Promise<number> => {
  mkdirSync(output, { recursive: true });
  try {
    await startGuest(out);
    mustRun("ssh", sshArgs(out, ["mkdir", "-p", GUEST_WORK, GUEST_OUT]));
    // the guest installs the folder from its lockfile, thus the modules of the runner stay out
    await pipeTo(["tar", "-C", folder, "--exclude=node_modules", "-cf", "-", "."], ["ssh", ...sshArgs(out, ["tar", "-C", GUEST_WORK, "-xf", "-"])]);
    const input: GuestRun = { argv, limitMs };
    const status = statusOf("ssh", sshArgs(out, ["node", "/lab/packages/harness/src/vm.ts", "guest-run"]), { input: JSON.stringify(input) });
    await pipeTo(["ssh", ...sshArgs(out, ["tar", "-C", GUEST_OUT, "-cf", "-", "."])], ["tar", "-xf", "-", "-C", output]);
    return status;
  } finally {
    await stopGuest(out);
  }
};

/** The catalogs' bands read the HZ of the kernel that the lab operates on. */
const runCells = (only: string, out: string, base: NodeJS.ProcessEnv): number => {
  const hz = hzOf(readFileSync(`/boot/config-${release()}`, "utf8"));
  if (hz === null) throw new Error(`the configuration of ${release()} gives no CONFIG_HZ`);
  mkdirSync(out, { recursive: true });
  return statusOf("pnpm", ["--filter", "@systems/cells", "exec", "vitest", "run", "src/run.test.ts"], { cwd: REPOSITORY, env: cellsEnv(only, out, hz, base) });
};

/** This function applies the faults of the tier in the guest of an arm, and gives 1 when a fault did not end. */
const runFaults = async (out: string, file: string): Promise<number> => {
  const faults = await runVmFaults({
    command: (words) => ["ssh", ...sshArgs(out, ["node", FAULTS_GUEST, ...words])],
    boot: () => startGuest(out),
    cut: () => cutPower(out),
  });
  writeFileSync(file, `${JSON.stringify(faults, null, 2)}\n`);
  return faults.error === null ? 0 : 1;
};

/** This function makes a new disk for a guest, as an overlay of the disk of the tier. */
const newDisk = (out: string, node: GuestNode): void => mustRun("qemu-img", ["create", "-q", "-f", "qcow2", "-b", join(out, "root.img"), "-F", "raw", join(out, node.drive)]);

/** This function applies the faults of a group in two guests on new disks, and gives 1 when a fault did not end. */
const runGroup = async (out: string, file: string): Promise<number> => {
  const nodes = Object.values(GROUP_NODES);
  for (const node of nodes) newDisk(out, node);
  try {
    const group = await runVmGroup({
      command: (member, words) => ["ssh", ...sshArgs(out, ["node", GROUP_GUEST, member, ...words], GROUP_NODES[member].sshPort)],
      boot: (member) => startGuest(out, GROUP_NODES[member], LINKED_CPUS),
      cut: (member) => cutPower(out, GROUP_NODES[member]),
    });
    writeFileSync(file, `${JSON.stringify(group, null, 2)}\n`);
    return group.error === null ? 0 : 1;
  } finally {
    // no file of these disks is a record, thus a cut is the fast end
    for (const node of nodes) await cutPower(out, node);
  }
};

/** This function starts a process that gives sockets, and returns when each socket is there. */
export const withSockets = async (name: string, argv: Command, sockets: readonly string[]): Promise<ChildProcess> => {
  for (const socket of sockets) rmSync(socket, { force: true });
  const [file, ...args] = argv;
  const child = spawn(file, args, { stdio: ["ignore", "inherit", "inherit"] });
  let failure: string | null = null;
  child.once("error", (error) => (failure = error.message));
  child.once("exit", (code, signal) => (failure ??= `status ${String(code ?? signal)}`));
  const end = Date.now() + SOCKET_LIMIT_MS;
  while (!sockets.every((socket) => existsSync(socket))) {
    if (failure !== null || Date.now() >= end) {
      child.kill("SIGKILL");
      throw new Error(`the ${name} did not start: ${failure ?? "it made no socket"}`);
    }
    await sleep(100);
  }
  return child;
};

/** This function starts the process of the store on a new file. */
const openStore = (out: string): Promise<ChildProcess> => {
  mustRun("truncate", ["--size", `${VM_STORE_MIB}M`, join(out, "store.img")]);
  return withSockets("store", ["qemu-nbd", ...storeArgs(out)], [join(out, STORE_SOCKET)]);
};

/** This function starts the process of the switch, with one socket for each port. */
export const openSwitch = (out: string, ports: readonly string[]): Promise<ChildProcess> =>
  withSockets("switch", [process.execPath, SWITCH_PROGRAM, out, ...ports], ports.map((port) => switchSocket(out, port)));

/** This function tests the parts of a host in three guests on new disks, and gives 1 when a part did not end. */
const runHost = async (out: string, file: string): Promise<number> => {
  const nodes = Object.values(HOST_NODES);
  for (const node of nodes) newDisk(out, node);
  let store: ChildProcess | undefined;
  let wires: ChildProcess | undefined;
  try {
    const host = await runVmHost({
      command: (guest, words) => ["ssh", ...sshArgs(out, ["node", HOST_GUEST, guest, ...words], HOST_NODES[guest].sshPort)],
      boot: async (guest) => {
        const node = HOST_NODES[guest];
        if (node.ports !== undefined) wires ??= await openSwitch(out, node.ports);
        return startGuest(out, node, LINKED_CPUS);
      },
      cut: (guest) => cutPower(out, HOST_NODES[guest]),
      moves: () => switchMoves(out),
      faults: () => switchFaults(out),
      openStore: async () => void (store = await openStore(out)),
      holdStore: (held) => {
        if (store?.kill(held ? "SIGSTOP" : "SIGCONT") !== true) throw new Error("the store has no process");
      },
    });
    writeFileSync(file, `${JSON.stringify(host, null, 2)}\n`);
    return host.error === null ? 0 : 1;
  } finally {
    for (const node of nodes) await cutPower(out, node);
    store?.kill("SIGKILL");
    wires?.kill("SIGKILL");
  }
};

const runArm = async (out: string, layer: string, name: string, only: string): Promise<number> => {
  const records = join(out, "records");
  mkdirSync(records, { recursive: true });
  if (layer === "e1") return runCells(only, join(records, name), process.env);
  if (layer !== "e4") throw new Error(`an arm is e1 or e4, not ${layer}`);
  try {
    // the boot record comes first: the gate of the tier reads it, also when a cell fails
    const boot = await startGuest(out);
    writeFileSync(bootFileOf(records, name), `${JSON.stringify(boot, null, 2)}\n`);
    const input: GuestCells = { only, out: `/out/${name}`, runner: readFileSync(join(out, "runner.json"), "utf8").trim() };
    const status = statusOf("ssh", sshArgs(out, ["node", "/lab/packages/harness/src/vm.ts", "guest-cells"]), { input: JSON.stringify(input) });
    // the records come back first: a failed arm keeps what it measured
    await pipeTo(["ssh", ...sshArgs(out, ["tar", "-C", "/out", "-cf", "-", name])], ["tar", "-xf", "-", "-C", records]);
    // the faults take the power of the guest, thus they come after the records. One arm of a run is sufficient
    if (readdirSync(records).some((each) => each.endsWith(FAULTS_END))) return status;
    const faults = await runFaults(out, faultsFileOf(records, name));
    // the two guests of the group need the CPUs and the memory of the first guest
    await stopGuest(out);
    const group = await runGroup(out, groupFileOf(records, name));
    const host = await runHost(out, hostFileOf(records, name));
    return status || faults || group || host;
  } finally {
    await stopGuest(out);
  }
};

const main = async (args: readonly string[]): Promise<number> => {
  const [command, ...rest] = args;
  const inputs = (count: number): readonly string[] => {
    if (rest.length !== count) throw new Error(`the command ${String(command)} takes ${count} inputs`);
    return rest;
  };
  switch (command) {
    case "kernel": {
      const [out, version, sum, hz] = inputs(4) as readonly [string, string, string, string];
      buildKernel(out, version, sum, hz);
      return 0;
    }
    case "root": {
      const [out, name = LAB_GUEST.name] = rest.length === 2 ? rest : inputs(1);
      await buildDisk(out as string, guestOf(name));
      return 0;
    }
    case "arm": {
      const [out, layer, name, only] = inputs(4) as readonly [string, string, string, string];
      return runArm(out, layer, name, only);
    }
    case "guest-cells": {
      const input = JSON.parse(readFileSync(0, "utf8")) as GuestCells;
      return runCells(input.only, input.out, { ...process.env, LAB_RUNNER: input.runner });
    }
    case "run": {
      const [out, folder, limit, output, argv] = inputs(5) as readonly [string, string, string, string, string];
      return runCommand(out, folder, limitOf(limit), output, argvOf(argv));
    }
    case "guest-run": {
      const input = JSON.parse(readFileSync(0, "utf8")) as GuestRun;
      return runInGuest({ argv: argvOf(JSON.stringify(input.argv)), limitMs: input.limitMs });
    }
    default:
      throw new Error(`no command ${String(command)}`);
  }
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
