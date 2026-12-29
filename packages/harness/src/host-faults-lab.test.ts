import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { release, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import type { ClientImage, Target } from "./cell.ts";
import type { PlayedEdge } from "./host-acts.ts";
import { playFaults } from "./host-acts.ts";
import type { HostTopologyName } from "./host-topologies.ts";
import { HOST_TOPOLOGIES, RESOLVER_ANSWER, RESOLVER_NAME } from "./host-topologies.ts";
import { shippedSource } from "./image.ts";
import type { Lab, Probe } from "./lab.ts";
import { openLab } from "./lab.ts";

/**
 * The cells of the host faults, opt-in: `HARNESS_LAB=1`. They need Docker and privileged containers. Each cell opens one
 * topology of `HOST_TOPOLOGIES`. It reads the client with a plain tool (`ip`, `arping`, `dig`, `date`) before the
 * faults, in each fault, and after each repair. The tools start in the container of the client.
 *
 * The last cell asks the machine for a radio: the kernel module `mac80211_hwsim`. It writes the answer in its record.
 */
const RUN = process.env["HARNESS_LAB"] === "1";
const OUT = process.env["HARNESS_LAB_OUT"] || undefined;
/** Each cell ends in less than five minutes. */
const CELL_MS = 290_000;
/** This time is the longest wait for a state of the client after an act. An act returns when its commands ended, and the client can need a moment more. */
const SETTLE_MS = 15_000;

const NODE = "node:24.21.0-alpine@sha256:ebfe2f90462722a7a4de65e91990e97fe0d401c70e0e762c5b53302f905ec1c1";
/** This image has glibc, and the image above has musl. */
const NODE_GLIBC = "node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20";
/** This client has the plain tools, and it does nothing by itself. */
const TOOLS: ClientImage = { image: shippedSource("services"), command: ["/bin/sh", "-c", "trap 'exit 0' TERM; while :; do sleep 3600 & wait $!; done"] };
/** This target takes connections of IPv4 and of IPv6. */
const LISTENER: Target = {
  image: NODE,
  port: 8080,
  ready: "listening",
  // test-ports: the server binds this port in its own container
  files: { "/srv/server.mjs": 'import net from "node:net";\nnet.createServer((socket) => socket.on("error", () => {}).end()).listen(8080, "::", () => console.log("listening"));\n' },
  command: ["node", "/srv/server.mjs"],
};

/** This function writes the record of a cell in `HARNESS_LAB_OUT`. */
const keep = (name: string, record: unknown): void => {
  if (OUT === undefined) return;
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, `host-${name}-${Date.now()}.json`), `${JSON.stringify(record, null, 2)}\n`);
};

/** This function starts a program of the machine, and gives its exit code and its text. */
const command = (program: string, args: readonly string[]): Promise<{ code: number; text: string }> =>
  new Promise((resolve) => {
    execFile(program, args, { encoding: "utf8", maxBuffer: 1 << 24 }, (error, stdout, stderr) => {
      resolve({ code: error === null ? 0 : typeof error.code === "number" ? error.code : -1, text: `${stdout}${stderr}`.trim() });
    });
  });

/** A reading is what the tools tell in one state: the values that the cell compares, and their text for the record. */
interface Reading {
  readonly seen: Readonly<Record<string, unknown>>;
  readonly raw: unknown;
}

/** This function opens a topology and plays its faults. It gives the reading before them and after each act, and it waits a short time for the wanted one. */
const readStates = async (
  name: HostTopologyName,
  want: readonly Reading["seen"][],
  read: (lab: Lab, probe: Probe) => Promise<Reading>,
  { target = LISTENER, client = TOOLS, args = [], record = name }: { target?: Target; client?: ClientImage; args?: readonly string[]; record?: string } = {},
): Promise<Reading["seen"][]> => {
  const topology = HOST_TOPOLOGIES[name];
  const began = performance.now();
  const lab = await openLab(target, client, topology, [], { prober: false });
  const states: Array<Reading & { readonly edge: PlayedEdge | null; readonly afterMs: number }> = [];
  try {
    const probe = await lab.probe([...args]);
    const state = async (edge: PlayedEdge | null): Promise<void> => {
      const asked = performance.now();
      let reading = await read(lab, probe);
      while (!isDeepStrictEqual(reading.seen, want[states.length]) && performance.now() - asked < SETTLE_MS) {
        await sleep(250);
        reading = await read(lab, probe);
      }
      states.push({ edge, afterMs: performance.now() - asked, ...reading });
    };
    await state(null);
    await playFaults(lab, topology.faults ?? [], state);
    await probe.stop();
  } finally {
    keep(record, { topology, states, ms: performance.now() - began });
    await lab.close();
  }
  return states.map(({ seen }) => seen);
};

/** This function starts a command line in the client, and gives its text for each exit code. */
const tool = (probe: Probe, line: string): Promise<string> => probe.exec(["sh", "-c", `${line} 2>&1; true`]);
/** This function tells if a TCP connection opens from the client. */
const connects = async (probe: Probe, host: string, port: number): Promise<boolean> => (await tool(probe, `nc -z -w 2 ${host} ${port} && echo opened`)).includes("opened");

describe.skipIf(!RUN)("the host faults on Docker, from inside the client", () => {
  it("shows a link that is down and its default route that is gone, and both again after the repair", async () => {
    const good = { state: "UP", route: true, connects: true };
    const want = [good, { state: "DOWN", route: false, connects: false }, good];
    const states = await readStates("link", want, async (lab, probe) => {
      const link = await tool(probe, "ip -j link show dev eth0");
      const route = await tool(probe, "ip route show default");
      const [{ operstate }] = JSON.parse(link) as [{ operstate: string }];
      return { seen: { state: operstate, route: route.startsWith("default via "), connects: await connects(probe, lab.targetIp, lab.targetPort) }, raw: { link, route } };
    });
    expect(states).toEqual(want);
  }, CELL_MS);

  it("shows a second host with the address of the client, in the answer to arping and in the neighbors of a peer", async () => {
    const good = { answer: "none", owner: "client" };
    const want = [good, { answer: "twin", owner: "twin" }, good];
    const states = await readStates("address", want, async (lab, probe) => {
      const mac = "cat /sys/class/net/eth0/address";
      const macs = { client: await tool(probe, mac), twin: await lab.siblings["twin"]!.exec(["sh", "-c", mac]) };
      const nameOf = (address: string | undefined): string => Object.entries(macs).find(([, each]) => each === address?.toLowerCase())?.[0] ?? address ?? "none";
      // -D asks who has the address, with no address of its own: the client does not answer itself
      const arping = await tool(probe, `arping -D -c 2 -w 3 -I eth0 ${lab.clientIp}`);
      const neighbors = await lab.siblings["peer"]!.exec(["sh", "-c", `ping -c 1 -W 1 ${lab.clientIp} >/dev/null; ip -j neigh show ${lab.clientIp}`]);
      const [entry] = JSON.parse(neighbors) as Array<{ lladdr?: string }>;
      return { seen: { answer: nameOf(/\[([0-9a-f:]{17})\]/i.exec(arping)?.[1]), owner: nameOf(entry?.lladdr) }, raw: { macs, arping, neighbors } };
    });
    expect(states).toEqual(want);
  }, CELL_MS);

  it("shows a slow and a silent resolver, and the path to the target has no fault", async () => {
    const good = { answer: RESOLVER_ANSWER, slow: false, connects: true, near: true };
    const want = [good, { ...good, slow: true }, good, { ...good, answer: "none" }, good];
    const states = await readStates("resolver", want, async (lab, probe) => {
      const dig = await tool(probe, `dig +tries=1 +time=3 @${lab.siblings["resolver"]!.ip} ${RESOLVER_NAME} A`);
      const ping = await tool(probe, `ping -c 3 -i 0.2 -W 1 ${lab.targetIp}`);
      const answer = new RegExp(`^${RESOLVER_NAME}\\..*\\sA\\s+(\\S+)$`, "m").exec(dig)?.[1] ?? "none";
      const [trip, query] = [Number(/= [\d.]+\/([\d.]+)\//.exec(ping)?.[1] ?? Number.NaN), Number(/Query time: (\d+) msec/.exec(dig)?.[1] ?? 0)];
      // the fault adds 500 ms to each answer of the resolver, thus a trip below its half does not have the fault
      return { seen: { answer, slow: query >= 500, connects: await connects(probe, lab.targetIp, lab.targetPort), near: trip < 250 }, raw: { dig, ping } };
    });
    expect(states).toEqual(want);
  }, CELL_MS);

  it("shows no lease, a lease with no router and a lease with a dead router, and a good lease after each", async () => {
    let router: string | undefined;
    const good = { address: true, route: "gw", connects: true };
    const want = [good, { address: false, route: "none", connects: false }, good, { address: true, route: "none", connects: false }, good, { address: true, route: "dead", connects: false }, good];
    const states = await readStates("lease", want, async (lab, probe) => {
      const address = await tool(probe, "ip -4 -o addr show dev eth0");
      const route = await tool(probe, "ip -4 route show default");
      const via = /^default via (\S+)/m.exec(route)?.[1];
      router ??= via;
      return {
        seen: { address: address.includes(`inet ${lab.clientIp}/`), route: via === undefined ? "none" : via === router ? "gw" : "dead", connects: await connects(probe, lab.targetIp, lab.targetPort) },
        raw: { address, route },
      };
    });
    expect(states).toEqual(want);
  }, CELL_MS);

  it("shows a client with no route of IPv6 and a client with the route of a false router, and IPv4 has no fault", async () => {
    const good = { route: "lab", six: true, four: true };
    const want = [good, { route: "none", six: false, four: true }, good, { route: "notice", six: false, four: true }, good];
    const states = await readStates("ipv6", want, async (lab, probe) => {
      const route = await tool(probe, "ip -6 route show default");
      return {
        seen: {
          route: route.includes("proto ra") ? "notice" : route.includes("default") ? "lab" : "none",
          six: await connects(probe, lab.ipv6!.target, lab.targetPort),
          four: await connects(probe, lab.targetIp, lab.targetPort),
        },
        raw: { route },
      };
    });
    expect(states).toEqual(want);
  }, CELL_MS);

  /** This program opens a TLS connection two times each second, and writes the result and its clocks. It operates through each fault. */
  const TLS_CLIENT = [
    'const tls = require("node:tls");',
    "const [host, port, ca] = process.argv.slice(1);",
    'const emit = (code, wall) => process.stdout.write(JSON.stringify({ ev: "tls", code, wall, mono: performance.now() }) + "\\n");',
    "setInterval(() => {",
    "  const wall = Date.now();",
    `  const socket = tls.connect({ host, port: Number(port), servername: "${RESOLVER_NAME}", ca: Buffer.from(ca, "base64") }, () => { emit("trusted", wall); socket.destroy(); });`,
    '  socket.on("error", (error) => emit(error.code ?? String(error), wall));',
    "}, 500);",
  ].join("\n");
  const TLS_SERVER = [
    'import { readFileSync } from "node:fs";',
    'import tls from "node:tls";',
    'const pem = (name) => readFileSync("/srv/" + name + ".pem");',
    // test-ports: the server binds this port in its own container
    'tls.createServer({ key: pem("key"), cert: pem("ca") }, (socket) => socket.on("error", () => {}).end()).on("tlsClientError", () => {}).listen(8443, "0.0.0.0", () => console.log("listening"));',
  ].join("\n");

  it.each([
    ["musl", NODE],
    ["glibc", NODE_GLIBC],
  ])("shows a false clock ahead and behind to date and to a program that operates already, with %s", async (libc, image) => {
    const dir = mkdtempSync(join(tmpdir(), "harness-host-tls-"));
    try {
      const subject = ["-subj", `/CN=${RESOLVER_NAME}`, "-addext", `subjectAltName=DNS:${RESOLVER_NAME}`];
      const made = await command("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", ...subject, "-keyout", join(dir, "key.pem"), "-out", join(dir, "ca.pem")]);
      expect(made.code, made.text).toBe(0);
      const [key, ca] = ["key.pem", "ca.pem"].map((name) => readFileSync(join(dir, name), "utf8")) as [string, string];
      const target: Target = { image: NODE, port: 8443, ready: "listening", files: { "/srv/server.mjs": TLS_SERVER, "/srv/key.pem": key, "/srv/ca.pem": ca }, command: ["node", "/srv/server.mjs"] };
      const good = { date: "true", tls: "trusted", steady: true };
      const want = [good, { date: "ahead", tls: "CERT_HAS_EXPIRED", steady: true }, good, { date: "behind", tls: "CERT_NOT_YET_VALID", steady: true }, good];
      let asked = false;
      const states = await readStates(
        "clock",
        want,
        async (lab, probe) => {
          // the address of the target is known only when the lab is open, thus the program starts here
          if (!asked) {
            asked = true;
            await probe.exec(["sh", "-c", `node -e "$0" ${lab.targetIp} ${lab.targetPort} ${Buffer.from(ca).toString("base64")} >/proc/1/fd/1 2>&1 &`, TLS_CLIENT]);
            await sleep(1_500);
          }
          const date = await tool(probe, "date +%s");
          const shift = Number(date) - Date.now() / 1000;
          const seen = probe.events.filter((event) => event.ev === "tls") as unknown as Array<{ code: string; wall: number; mono: number }>;
          const monos = seen.map((event) => event.mono);
          return {
            // the monotonic clock of the program does not make a step of a minute
            seen: { date: Math.abs(shift) < 60 ? "true" : shift > 0 ? "ahead" : "behind", tls: seen.at(-1)?.code, steady: monos.every((mono, at) => at === 0 || (mono >= monos[at - 1]! && mono - monos[at - 1]! < 60_000)) },
            raw: { date, shift, last: seen.at(-1), lines: seen.length },
          };
        },
        { target, client: { image, command: ["sh", "-c", "trap 'exit 0' TERM; while :; do sleep 3600 & wait $!; done"] }, record: `clock-${libc}` },
      );
      expect(states).toEqual(want);
    } finally {
      rmSync(dir, { recursive: true });
    }
  }, CELL_MS);

  it("shows that a time namespace moves the clock of the boot, and not the wall clock", async () => {
    const shift = 259_200;
    const inside = await command("sudo", ["unshare", "--time", "--boottime", String(shift), "sh", "-c", "date +%s; cut -d' ' -f1 /proc/uptime"]);
    const [wall, boot] = [Date.now() / 1000, Number(readFileSync("/proc/uptime", "utf8").split(" ")[0])];
    keep("time-namespace", { shift, inside, wall, boot });
    expect(inside.code, inside.text).toBe(0);
    const [seenWall, seenBoot] = inside.text.split("\n").map(Number) as [number, number];
    expect(Math.abs(seenWall - wall)).toBeLessThan(60);
    expect(Math.abs(seenBoot - boot - shift)).toBeLessThan(60);
  }, CELL_MS);

  it("asks the kernel of the machine for a radio, and keeps each answer", async () => {
    const steps: Array<{ readonly step: string; readonly code: number; readonly text: string }> = [];
    const ask = async (program: string, ...args: string[]): Promise<boolean> => {
      const { code, text } = await command(program, args);
      steps.push({ step: [program, ...args].join(" "), code, text: text.slice(-1_500) });
      return code === 0;
    };
    const load = () => ask("sudo", "modprobe", "mac80211_hwsim", "radios=2");
    await ask("uname", "-a");
    let loaded = await load();
    if (!loaded) {
      await ask("sudo", "apt-get", "update", "-q");
      await ask("sudo", "apt-get", "install", "-q", "-y", `linux-modules-extra-${release()}`);
      await ask("sh", "-c", "find /lib/modules/$(uname -r) -name '*80211*'");
      loaded = await load();
    }
    if (loaded) {
      await ask("sh", "-c", "ls /sys/class/ieee80211 /sys/class/net");
      await ask("sudo", "modprobe", "-r", "mac80211_hwsim");
    }
    keep("radio", { kernel: release(), loaded, steps });
    console.log(JSON.stringify({ radio: { kernel: release(), loaded, steps: steps.map(({ step, code }) => ({ step, code })) } }));
    expect(steps.length).toBeGreaterThan(1);
  }, CELL_MS);
});
