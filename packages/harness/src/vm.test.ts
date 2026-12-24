import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  argvOf,
  BOOT_LIMIT_MS,
  cellsEnv,
  consoleOf,
  diskKernelOf,
  endOf,
  fragmentOf,
  guestOf,
  GUESTS,
  hostsOf,
  hzOf,
  installArgs,
  kernelPinOf,
  type KernelPins,
  kernelUrl,
  LAB_GUEST,
  LIMIT_STATUS,
  limitOf,
  missingOptions,
  NODE0,
  nodeOf,
  pipeTo,
  PROXMOX_GUEST,
  qemuArgs,
  sshArgs,
  type Guest,
  type GuestNode,
  startErrorOf,
} from "./vm.ts";

describe("the kernel of a guest", () => {
  it("takes the source from the folder of its major version", () => {
    expect(kernelUrl("6.18.60")).toBe("https://cdn.kernel.org/pub/linux/kernel/v6.x/linux-6.18.60.tar.xz");
  });

  it("keeps each option and adds the HZ of the input", () => {
    expect(fragmentOf("# a comment\nCONFIG_A=y\n\n# CONFIG_B is not set\nCONFIG_C=m\n", "250")).toEqual(["CONFIG_A=y", "CONFIG_C=m", "CONFIG_HZ_250=y"]);
  });

  it("reads the options of the file of this tier, with no option twice", () => {
    const fragment = fragmentOf(readFileSync(new URL("../vm/kernel.config", import.meta.url), "utf8"), "1000");
    expect(fragment.length).toBeGreaterThan(100);
    expect(new Set(fragment).size).toBe(fragment.length);
  });

  it("leaves out only the options that a version does not have", () => {
    expect(fragmentOf("CONFIG_A=y\nCONFIG_AB=y\nCONFIG_C=y\n", "100", ["CONFIG_A"])).toEqual(["CONFIG_AB=y", "CONFIG_C=y", "CONFIG_HZ_100=y"]);
  });

  it("pins two kernels of two series, and each option that a pin leaves out is an option of this tier", () => {
    const pins = JSON.parse(readFileSync(new URL("../vm/linux.json", import.meta.url), "utf8")) as KernelPins;
    const options = readFileSync(new URL("../vm/kernel.config", import.meta.url), "utf8");
    const all = [pins, ...pins.others];
    expect(all.length).toBeGreaterThan(1);
    expect(new Set(all.map(({ version }) => version.split(".").slice(0, 2).join("."))).size).toBe(all.length);
    expect(pins.without).toBeUndefined();
    for (const { version, sha256, without = [] } of all) {
      expect(version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(fragmentOf(options, "1000", without)).toHaveLength(fragmentOf(options, "1000").length - without.length);
    }
  });

  it("finds the pin of a version, and names the versions in the error", () => {
    const pins: KernelPins = { version: "6.18.1", sha256: "a", others: [{ version: "6.12.1", sha256: "b", without: ["CONFIG_A"] }] };
    expect(kernelPinOf(pins)).toBe(pins);
    expect(kernelPinOf(pins, "")).toBe(pins);
    expect(kernelPinOf(pins, "6.12.1").without).toEqual(["CONFIG_A"]);
    expect(() => kernelPinOf(pins, "6.6.1")).toThrow("no kernel 6.6.1 in linux.json: the kernels are 6.18.1, 6.12.1");
  });

  it("names an option that left the final configuration", () => {
    expect(missingOptions(["CONFIG_A=y", "CONFIG_B=y"], "CONFIG_A=y\n# CONFIG_B is not set\n")).toEqual(["CONFIG_B=y"]);
  });

  it("does not take an option with another value as the same option", () => {
    expect(missingOptions(["CONFIG_A=y"], "CONFIG_A=m\n")).toEqual(["CONFIG_A=y"]);
  });

  it("reads the HZ from a configuration", () => {
    expect(hzOf("CONFIG_HZ_1000=y\nCONFIG_HZ=1000\n")).toBe("1000");
    expect(hzOf("CONFIG_HZ_1000=y\n")).toBeNull();
  });
});

describe("the guest", () => {
  it("boots with no boot loader, on an overlay, with the port of ssh on the loopback", () => {
    const args = qemuArgs("/vm", 4);
    expect(args[args.indexOf("-smp") + 1]).toBe("4");
    expect(args[args.indexOf("-kernel") + 1]).toContain("bzImage");
    expect(args[args.indexOf("-append") + 1]).toContain("nf_conntrack.hashsize=16384");
    expect(args[args.indexOf("-drive") + 1]).toContain("node0.qcow2");
    expect(args[args.indexOf("-netdev") + 1]).toContain("hostfwd=tcp:127.0.0.1:2222-:22");
  });

  // The one guest of the VM tier keeps its argv from before the nodes of the k3s rung, word for word.
  it("keeps the argv of the one guest of the VM tier", () => {
    const line = "console=ttyS0 root=/dev/vda rw net.ifnames=0 panic=1 nf_conntrack.hashsize=16384";
    const old = [
      ...["-name", "node0", "-enable-kvm", "-cpu", "host", "-smp", "4", "-m", "12G", "-display", "none"],
      ...["-kernel", join("/vm", "bzImage"), "-append", line],
      ...["-drive", `file=${join("/vm", "node0.qcow2")},if=virtio,format=qcow2,cache=none`],
      ...["-netdev", "user,id=net0,hostfwd=tcp:127.0.0.1:2222-:22", "-device", "virtio-net-pci,netdev=net0"],
      ...["-serial", `file:${join("/vm", "console.log")}`, "-pidfile", join("/vm", "qemu.pid"), "-daemonize"],
    ];
    expect(qemuArgs("/vm", 4)).toEqual(old);
    expect(qemuArgs("/vm", 4, NODE0)).toEqual(old);
  });

  it("gives a node its own files, forwards and link, with its own MAC address", () => {
    const node: GuestNode = {
      name: "agent",
      drive: "agent.qcow2",
      console: "agent.console.log",
      pid: "agent.pid",
      memory: "5G",
      sshPort: 2224,
      forwards: [[16443, 6443]],
      link: { mode: "connect", port: 47001, mac: "52:54:00:00:01:02" },
    };
    const args = qemuArgs("/vm", 2, node);
    expect(args.slice(0, 2)).toEqual(["-name", "agent"]);
    expect(args[args.indexOf("-m") + 1]).toBe("5G");
    expect(args[args.indexOf("-drive") + 1]).toContain("agent.qcow2");
    expect(args.filter((_, index) => args[index - 1] === "-netdev")).toEqual([
      "user,id=net0,hostfwd=tcp:127.0.0.1:2224-:22,hostfwd=tcp:127.0.0.1:16443-:6443",
      "socket,id=net1,connect=127.0.0.1:47001",
    ]);
    expect(args.filter((_, index) => args[index - 1] === "-device")).toEqual(["virtio-net-pci,netdev=net0", "virtio-net-pci,netdev=net1,mac=52:54:00:00:01:02"]);
    expect(args[args.indexOf("-pidfile") + 1]).toBe(join("/vm", "agent.pid"));
  });

  it("gets its command after the host, as separate words", () => {
    const args = sshArgs("/vm", ["docker", "info"]);
    expect(args.slice(-3)).toEqual(["root@127.0.0.1", "docker", "info"]);
    expect(args[args.indexOf("-p") + 1]).toBe("2222");
    expect(sshArgs("/vm", ["true"], 2223)[sshArgs("/vm", ["true"], 2223).indexOf("-p") + 1]).toBe("2223");
  });
});

describe("a guest as data", () => {
  /** A guest of a distribution: its kernel comes from its packages, and an API tells when it is ready. */
  const other: Guest = { name: "other", dockerfile: "other.Dockerfile", kernel: "disk", ready: ["systemctl", "is-active", "api"] };
  const boot = ["config-6.14.8-2-pve", "initrd.img-6.14.8-2-pve", "vmlinuz-6.14.8-2-pve"];

  it("finds a guest by its name, and names the guests in the error", () => {
    expect(guestOf("lab")).toBe(LAB_GUEST);
    expect(guestOf("other", [LAB_GUEST, other])).toBe(other);
    expect(() => guestOf("none", [LAB_GUEST, other])).toThrow("no guest none: the guests are lab, other");
  });

  it("starts each disk from an image with a digest", () => {
    expect(new Set(GUESTS.map((guest) => guest.name)).size).toBe(GUESTS.length);
    for (const guest of GUESTS) {
      const text = readFileSync(new URL(`../vm/${guest.dockerfile}`, import.meta.url), "utf8");
      const images = text.split("\n").filter((line) => line.startsWith("FROM "));
      expect(images.length).toBeGreaterThan(0);
      for (const image of images) expect(image).toMatch(/@sha256:[0-9a-f]{64}\b/);
    }
  });

  it("gives the name of a guest the loopback, or the address that its network unit sets", () => {
    expect(hostsOf(LAB_GUEST)).toBe("127.0.0.1 localhost guest\n");
    expect(hostsOf(PROXMOX_GUEST)).toBe("127.0.0.1 localhost\n10.0.2.15 guest\n");
    expect(readFileSync(new URL("../vm/lab-net.service", import.meta.url), "utf8")).toContain(`ip address add ${String(PROXMOX_GUEST.address)}/24 dev eth0`);
  });

  it("gives the address to the NIC of virtio in the guest of Proxmox VE, also when udev changes its name late", () => {
    const disk = readFileSync(new URL(`../vm/${PROXMOX_GUEST.dockerfile}`, import.meta.url), "utf8");
    expect(disk).toContain("COPY packages/harness/vm/lab-net-proxmox.conf /etc/systemd/system/lab-net.service.d/device.conf");
    const unit = readFileSync(new URL("../vm/lab-net-proxmox.conf", import.meta.url), "utf8");
    // the empty line removes the commands of lab-net.service, which know the name eth0
    expect(unit).toMatch(/^ExecStart=\nExecStart=\/bin\/sh -ec '[^'\n]*'$/m);
    // systemd reads $$ as one $, and a file system of the test stands for /sys
    const sys = mkdtempSync(join(tmpdir(), "lab-net-"));
    try {
      const script = /-ec '([^']*)'/.exec(unit)![1]!.replaceAll("$$", "$").replaceAll("/sys/bus/virtio", sys);
      const nets = join(sys, "devices/virtio0/net");
      mkdirSync(join(sys, "devices/virtio1"), { recursive: true });
      const fakes = [
        // the driver comes while the unit waits, and the kernel calls its NIC eth0
        `sleep() { mkdir -p ${nets}/eth0; }`,
        `udevadm() { mv ${nets}/eth0 ${nets}/ens3; }`,
        `ip() { echo "ip $*"; }`,
      ];
      const run = spawnSync("/bin/sh", ["-ec", [...fakes, script].join("\n")], { encoding: "utf8", timeout: 10_000 });
      expect(run.stdout.trim().split("\n")).toEqual([
        "the NIC of the guest is ens3",
        "ip link set lo up",
        "ip link set ens3 up",
        `ip address add ${String(PROXMOX_GUEST.address)}/24 dev ens3`,
        "ip route add default via 10.0.2.2",
      ]);
    } finally {
      rmSync(sys, { recursive: true, force: true });
    }
  });

  it("shows the console of a failed boot as plain text, with its last lines", () => {
    const ok = "\u001b[0;32m  OK  \u001b[0m";
    const text = `\u001b[2J\u001b]0;guest\u0007[${ok}] Started pvestatd.\r\n\r\n   \r\n[${ok}] Started ssh.\r\n\u001b(Bguest login: `;
    expect(consoleOf(text)).toBe("[  OK  ] Started pvestatd.\n[  OK  ] Started ssh.\nguest login: ");
    expect(consoleOf(text, 1)).toBe("guest login: ");
    // a boot of systemd has some hundred lines, and the first failure is far from the end
    expect(consoleOf(Array.from({ length: 900 }, (_, line) => `line ${line}`).join("\r\n")).split("\n")).toHaveLength(600);
  });

  it("writes the state of a slow boot to the console before the time limit of the boot", () => {
    const unit = readFileSync(new URL("../vm/lab-state.service", import.meta.url), "utf8");
    const after = Number(/sleep (\d+);/.exec(unit)?.[1]);
    expect(after).toBeGreaterThan(60);
    expect(after * 1000).toBeLessThan(BOOT_LIMIT_MS - 30_000);
    for (const part of ["systemctl list-jobs", "systemctl --failed", "ip -brief address", "/dev/console"]) expect(unit).toContain(part);
    const disk = readFileSync(new URL(`../vm/${PROXMOX_GUEST.dockerfile}`, import.meta.url), "utf8");
    expect(disk).toMatch(/systemctl enable [^\n]*\blab-state\b/);
  });

  it("pins the key of the Proxmox repository, and the version of each package of Proxmox", () => {
    const text = readFileSync(new URL(`../vm/${PROXMOX_GUEST.dockerfile}`, import.meta.url), "utf8");
    expect(text).toMatch(/^ADD --checksum=sha256:[0-9a-f]{64} .*proxmox-archive-keyring-trixie\.gpg /m);
    const packages = [...text.matchAll(/^ {6}(\S+) \\$/gm)].map(([, name]) => name as string);
    expect(packages.filter((name) => !name.includes("="))).toEqual(["postfix"]);
    // the disk has one kernel, and the version of its package is in the name of that package
    const kernels = packages.filter((name) => /^proxmox-kernel-\d.*-pve-signed=/.test(name));
    expect(kernels).toEqual([expect.stringMatching(/^proxmox-kernel-(\S+)-pve-signed=\1$/)]);
  });

  it("boots the guest of the cells with no initrd, and the kernel of a disk with its initrd", () => {
    expect(nodeOf(LAB_GUEST)).toBe(NODE0);
    const args = qemuArgs("/vm", 4, nodeOf(other));
    expect(args[args.indexOf("-initrd") + 1]).toBe(join("/vm", "initrd.img"));
    expect(args.filter((arg, i) => arg !== "-initrd" && args[i - 1] !== "-initrd")).toEqual(qemuArgs("/vm", 4));
  });

  it("reads the kernel of a disk from the names in /boot", () => {
    expect(diskKernelOf([...boot, "grub", "System.map-6.14.8-2-pve"])).toEqual({
      release: "6.14.8-2-pve",
      image: "vmlinuz-6.14.8-2-pve",
      initrd: "initrd.img-6.14.8-2-pve",
      config: "config-6.14.8-2-pve",
    });
  });

  it("refuses a disk with no kernel, with two kernels, or with a file missing", () => {
    expect(() => diskKernelOf(["grub"])).toThrow("no kernel in /boot");
    expect(() => diskKernelOf([...boot, "vmlinuz-6.12.57+deb13-amd64"])).toThrow("more than one kernel in /boot: 6.14.8-2-pve, 6.12.57+deb13-amd64");
    expect(() => diskKernelOf(boot.slice(1))).toThrow("no config-6.14.8-2-pve in /boot");
    expect(() => diskKernelOf([boot[0] as string, boot[2] as string])).toThrow("no initrd.img-6.14.8-2-pve in /boot");
  });
});

describe("the command of the cells", () => {
  it("is one form for the runner and for a guest", () => {
    expect(cellsEnv("^T01", "/out/a", "1000", { PATH: "/bin" })).toEqual({
      PATH: "/bin",
      CELLS: "1",
      CELLS_ONLY: "^T01",
      CELLS_SHARD: "0/1",
      CELLS_OUT: "/out/a",
      CELLS_HZ: "1000",
    });
  });
});

describe("a run of one command in the guest", () => {
  it("reads its argv from a JSON list, thus no shell splits the words", () => {
    expect(argvOf('["node", "main.ts", "--out", "/out/a b"]')).toEqual(["node", "main.ts", "--out", "/out/a b"]);
  });

  it("refuses an argv that is empty, not a list, or not of strings", () => {
    expect(() => argvOf("[]")).toThrow("one string or more");
    expect(() => argvOf('"uname -r"')).toThrow("one string or more");
    expect(() => argvOf('["sleep", 1]')).toThrow("one string or more");
  });

  it("reads its time limit in seconds", () => {
    expect(limitOf("90")).toBe(90_000);
    expect(() => limitOf("0")).toThrow("count of seconds");
    expect(() => limitOf("1.5")).toThrow("count of seconds");
    expect(() => limitOf("")).toThrow("count of seconds");
  });

  it("installs the folder from its lockfile, or not at all", () => {
    expect(installArgs(["package.json", "pnpm-lock.yaml"])).toEqual(["pnpm", "install", "--frozen-lockfile"]);
    expect(installArgs(["package.json", "package-lock.json"])).toEqual(["npm", "ci"]);
    expect(installArgs(["README.md"])).toBeNull();
  });

  it("gives the exit code of the argv, and the codes of a shell for a signal, a limit and a start error", () => {
    expect(endOf(0, null, false)).toEqual({ ended: "exit", status: 0 });
    expect(endOf(3, null, false)).toEqual({ ended: "exit", status: 3 });
    expect(endOf(null, "SIGTERM", false)).toEqual({ ended: "signal", status: 143 });
    expect(endOf(null, "SIGKILL", true)).toEqual({ ended: "limit", status: LIMIT_STATUS });
    expect(endOf(null, "SIGTERM", true)).toEqual({ ended: "limit", status: LIMIT_STATUS });
    expect(startErrorOf(Object.assign(new Error("spawn x ENOENT"), { code: "ENOENT" }))).toEqual({ ended: "error", status: 127 });
    expect(startErrorOf(Object.assign(new Error("spawn x EACCES"), { code: "EACCES" }))).toEqual({ ended: "error", status: 126 });
  });
});

describe("a pipe of two commands", () => {
  // a node source gets EPIPE where another program gets SIGPIPE: this source ends quietly on it
  const quiet = "process.stdout.on('error', () => process.exit(0));";
  // this source writes its pid to the file of its first argument, then 8 MB, more than a pipe holds, or less
  // when its pipe breaks. A source that writes with no end grows with no limit on Windows: its writes end
  // before the bytes leave the process.
  const bounded = `${quiet} require('node:fs').writeFileSync(process.argv[1], String(process.pid)); let left = 128; const more = () => { if (left-- > 0) process.stdout.write('x'.repeat(65536), more); }; more();`;
  const gone = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  };
  const pidFile = (): string => join(mkdtempSync(join(tmpdir(), "pipe-")), "pid");

  it("ends when both sides end with no error", async () => {
    await expect(pipeTo(["node", "-e", "process.stdout.write('a')"], ["node", "-e", "process.stdin.resume()"])).resolves.toBeUndefined();
  });

  it("gives the sink the bytes of the source", async () => {
    const file = pidFile();
    await pipeTo(["node", "-e", "process.stdout.write('ab'.repeat(100000))"], ["node", "-e", `let n = 0; process.stdin.on('data', (b) => (n += b.length)).on('end', () => require('node:fs').writeFileSync(${JSON.stringify(file)}, String(n)))`]);
    expect(readFileSync(file, "utf8")).toBe("200000");
  });

  it("rejects if the source fails, which a shell pipe does not say", async () => {
    await expect(pipeTo(["node", "-e", "process.exit(3)"], ["node", "-e", "process.stdin.resume()"])).rejects.toThrow("node gave status 3");
  });

  it("rejects if the sink fails", async () => {
    await expect(pipeTo(["node", "-e", `${quiet} process.stdout.write('a')`], ["node", "-e", "process.exit(4)"])).rejects.toThrow("node gave status 4");
  });

  it("names each side that fails", async () => {
    await expect(pipeTo(["node", "-e", "process.exit(3)"], ["node", "-e", "process.exit(4)"])).rejects.toThrow("node gave status 3, and node gave status 4");
  });

  it("stops the source when the sink fails early, and settles only after the source ends", async () => {
    const file = pidFile();
    await expect(pipeTo(["node", "-e", bounded, file], ["node", "-e", "process.stdin.once('data', () => process.exit(4))"])).rejects.toThrow("node gave status 4");
    expect(gone(Number(readFileSync(file, "utf8")))).toBe(true);
  });

  it("stops the source when the sink does not start", async () => {
    const file = pidFile();
    await expect(pipeTo(["node", "-e", bounded, file], ["no-such-command-of-the-harness"])).rejects.toThrow("no-such-command-of-the-harness did not start");
    expect(gone(Number(readFileSync(file, "utf8")))).toBe(true);
  });

  it("rejects if the source does not start, and the sink reads the end of its input", async () => {
    await expect(pipeTo(["no-such-command-of-the-harness"], ["node", "-e", "process.stdin.resume()"])).rejects.toThrow("no-such-command-of-the-harness did not start");
  });

  // a program that is not node ends by SIGPIPE when its sink ends, as `yes` does under `head` in a shell
  it.skipIf(process.platform === "win32")("takes a source that ends by SIGPIPE after the sink ends with no error", async () => {
    await expect(pipeTo(["yes"], ["node", "-e", "process.stdin.once('data', () => process.exit(0))"])).resolves.toBeUndefined();
  });

  // a sink that reads nothing ends with bytes in the pipe: a pair of sockets gives `yes` ECONNRESET there, a FIFO gives it SIGPIPE
  it.skipIf(process.platform === "win32")("takes a source that ends by SIGPIPE after a sink that reads nothing ends", async () => {
    await expect(pipeTo(["yes"], ["node", "-e", "setTimeout(() => process.exit(0), 200)"])).resolves.toBeUndefined();
  });
});
