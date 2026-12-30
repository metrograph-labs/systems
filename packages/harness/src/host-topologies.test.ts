import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { hostProblems } from "./host-faults.ts";
import { HOST_CLIENT, HOST_TOPOLOGIES, HOST_TOPOLOGY_NAMES, RESOLVER_ANSWER, RESOLVER_NAME } from "./host-topologies.ts";
import { shippedSource } from "./image.ts";

const services = shippedSource("services");
const siblingsOf = (name: keyof typeof HOST_TOPOLOGIES) => HOST_TOPOLOGIES[name].host?.siblings ?? [];

describe("the records of the host topologies", () => {
  it("have the name of their part, and one plain NAT router between the client and the target", () => {
    for (const part of HOST_TOPOLOGY_NAMES) {
      const { name, hops } = HOST_TOPOLOGIES[part];
      expect(name).toBe(`host-${part}`);
      // the router is what gives the client a default route, and it keeps an idle flow longer than each play
      expect(hops, part).toEqual([{ name: "gw", kind: "router", form: "none", idle: { value: 60, unit: "s" } }]);
    }
  });

  it("have a client and siblings of the services image, and each one has its place", () => {
    expect(HOST_CLIENT.image).toEqual(services);
    expect(siblingsOf("address").map(({ name, side, image, ready }) => [name, side, image, ready])).toEqual([
      ["twin", "client", services, "ready"],
      ["peer", "client", services, "ready"],
    ]);
    expect(siblingsOf("resolver").map(({ name, side, image, ready }) => [name, side, image, ready])).toEqual([["resolver", "target", services, "started"]]);
    // the two hosts of the address part and the client do nothing by themselves
    for (const { command } of siblingsOf("address")) expect(command).toEqual(HOST_CLIENT.command);
  });

  it("keep an idle host up until a TERM, and the host then stops at once", async () => {
    const [program, ...args] = HOST_CLIENT.command;
    // the shell is the leader of its own group, thus the test can also stop the sleep that the shell leaves
    const host = spawn(program!, args, { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    try {
      const [text] = (await Promise.race([once(host.stdout, "data"), once(host, "exit").then(() => ["the host stopped with no word"])])) as [unknown];
      expect(String(text)).toBe("ready\n");
      expect(host.exitCode).toBeNull();
      const end = once(host, "exit");
      host.kill("SIGTERM");
      expect(await end).toEqual([0, null]);
    } finally {
      try {
        if (host.pid !== undefined) process.kill(-host.pid, "SIGKILL");
      } catch {
        // each process of the group stopped already
      }
    }
  }, 20_000);

  it("have a resolver that answers one name of the tests from its own words, and asks no other server", () => {
    expect([RESOLVER_NAME, RESOLVER_ANSWER]).toEqual(["lab.test", "192.0.2.1"]);
    expect(siblingsOf("resolver")[0]!.command).toEqual(["dnsmasq", "--keep-in-foreground", "--log-facility=-", "--user=root", "--no-resolv", "--no-hosts", "--address=/lab.test/192.0.2.1"]);
    // the resolver is slow first, and then it is silent: a silence gives no ICMP answer, as a blackhole on its path does
    expect(HOST_TOPOLOGIES.resolver.faults!.map(({ fault }) => fault)).toEqual([
      { kind: "sibling-netem", sibling: "resolver", netem: "delay 500ms" },
      { kind: "sibling", sibling: "resolver", fault: "silence" },
    ]);
  });

  it("move the clock three days ahead, then three days behind", () => {
    const days = HOST_TOPOLOGIES.clock.faults!.map(({ fault }) => (fault.kind === "clock" && fault.offset.unit === "s" ? fault.offset.value / 86_400 : undefined));
    expect(days).toEqual([3, -3]);
    expect(hostProblems(HOST_TOPOLOGIES.clock)).toEqual([]);
  });
});
