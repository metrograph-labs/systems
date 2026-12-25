import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { Resolver } from "node:dns/promises";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DIAGNOSIS_SERVICES, NETWORK_DNS_SCRIPT, NETWORK_HTTPS_SCRIPT, echoCount, networkAskArgv, networkCaseProblems, networkNames, openNetworkLab, serviceProblems, withServices, type NetworkAnswer } from "./network-lab.ts";
import { DIAGNOSIS_NETWORK, networkTopology } from "./network.ts";

const dir = mkdtempSync(join(tmpdir(), "network-lab-"));
const children: ChildProcess[] = [];
afterAll(() => {
  for (const child of children) child.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
});

/** This function starts a program of a host, and gives the port that it listens on. */
const start = async (name: string, script: string, args: readonly string[], env: NodeJS.ProcessEnv = {}): Promise<number> => {
  writeFileSync(join(dir, name), script);
  const child = spawn(process.execPath, [join(dir, name), ...args], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, ...env } });
  children.push(child);
  for await (const line of createInterface({ input: child.stdout })) return (JSON.parse(line) as { port: number }).port;
  throw new Error(`${name} ended`);
};

describe("the programs of the hosts", () => {
  it("name each host of the network, and no router", () => {
    expect(networkNames(DIAGNOSIS_NETWORK)).toEqual({ "client.test": "198.18.1.1", "target.test": "198.18.4.2", "reference.test": "198.18.5.2", "resolver.test": "198.18.6.2" });
  });
  it("go into the topology file, and a client with its own image keeps its own program", () => {
    const own = { ...DIAGNOSIS_NETWORK, nodes: DIAGNOSIS_NETWORK.nodes.map((node) => (node.name === "client" ? { ...node, image: "tool:1" } : node)) };
    const file = networkTopology("lab", withServices(own, DIAGNOSIS_SERVICES), { dir: "/tmp/x", host: { image: "node:24" } });
    expect(file).toContain('cmd: "node /opt/network/https.mjs target 443 /opt/network"');
    expect(file).toContain("image: tool:1\n      binds:");
    expect(file.match(/cmd:/g)).toHaveLength(3);
    expect(withServices(DIAGNOSIS_NETWORK, DIAGNOSIS_SERVICES).nodes[0]).toEqual({ name: "client", kind: "host", command: ["sleep", "infinity"] });
    expect(serviceProblems(own, { client: "https", r1: "dns" })).toEqual(["the host client has its own program, thus it does not start https", "the network has no host r1 for dns"]);
  });
  it("resolve a name of the network, and give NXDOMAIN for a different name", async () => {
    const port = await start("dns.mjs", NETWORK_DNS_SCRIPT, ["0", JSON.stringify(networkNames(DIAGNOSIS_NETWORK))]);
    const resolver = new Resolver({ timeout: 2000, tries: 1 });
    resolver.setServers([`127.0.0.1:${port}`]);
    expect(await resolver.resolve4("TARGET.test")).toEqual(["198.18.4.2"]);
    await expect(resolver.resolve4("nothing.test")).rejects.toMatchObject({ code: "ENOTFOUND" });
    await expect(resolver.resolve6("target.test")).rejects.toMatchObject({ code: "ENODATA" });
  });
});

describe("the HTTPS host", () => {
  beforeAll(() => {
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=lab.test", "-addext", "subjectAltName=DNS:target.test,IP:127.0.0.1", "-keyout", join(dir, "key.pem"), "-out", join(dir, "ca.pem")], { stdio: "ignore" });
  });
  it("answers a client that trusts the certificate of the lab", async () => {
    const port = await start("https.mjs", NETWORK_HTTPS_SCRIPT, ["target", "0", dir]);
    const client = `const text = async (path) => (await fetch("https://127.0.0.1:${port}" + path)).text(); process.stdout.write((await text("/x")) + (await text("/bytes/3")))`;
    expect(execFileSync(process.execPath, ["--input-type=module", "-e", client], { env: { ...process.env, NODE_EXTRA_CA_CERTS: join(dir, "ca.pem") }, encoding: "utf8" })).toBe("target GET /x\nxxx");
  });
});

describe("the client of a network", () => {
  it("prints an answer for each URL, and asks again after an error until its patience ends", async () => {
    let refused = 0;
    const server = createServer((request, response) => {
      // the first two requests of /late lose their connection
      if (request.url === "/late" && refused++ < 2) return void request.socket.destroy();
      response.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const ask = async (patienceMs: number, ...paths: readonly string[]): Promise<NetworkAnswer[]> => {
      const [program, ...args] = networkAskArgv(patienceMs, ...paths.map((path) => at + path));
      return JSON.parse((await promisify(execFile)(program!, args)).stdout) as NetworkAnswer[];
    };
    try {
      expect(await ask(0, "/", "/late")).toMatchObject([{ ok: true, asks: 1 }, { ok: false, asks: 1, error: expect.any(String) }]);
      expect(await ask(20_000, "/late")).toMatchObject([{ ok: true, asks: 2 }]);
    } finally {
      server.close();
    }
  });
});

describe("a case of a network lab", () => {
  it("sends more echo requests on a link with more loss", () => {
    const loss = (percent: number): number => echoCount({ kind: "loss", percent, link: "access", at: "client" });
    expect([echoCount({ kind: "none" }), loss(5), loss(50), loss(90), loss(100)]).toEqual([2, 5, 20, 100, 2]);
  });
  it("gives no read for a fault that did not act, and for a reach that is not the reach of the law", () => {
    const record = { code: { commit: "a".repeat(40), dirty: false }, image: { tag: "x", build: undefined }, idle: "netem dropped no packet at r2", expected: { client: [] }, measured: { client: ["target"] } };
    const problems = networkCaseProblems(record as never);
    expect(problems).toContain("no read: netem dropped no packet at r2");
    expect(problems).toContain("client reaches target");
  });
  it("does not open a network with a problem", async () => {
    const code = { commit: "a".repeat(40), dirty: false };
    await expect(openNetworkLab({ network: { ...DIAGNOSIS_NETWORK, links: [] }, code })).rejects.toThrow(RangeError);
    await expect(openNetworkLab({ network: DIAGNOSIS_NETWORK, services: { nobody: "dns" }, code })).rejects.toThrow(/no host nobody/);
  });
});
