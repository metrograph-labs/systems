import { describe, expect, it } from "vitest";
import { dhcpCommand, leaseOf, setNotices, stopService } from "./host-services.ts";

describe("the services of a local network", () => {
  it("reads a lease with its router, a lease with no router, and no lease", () => {
    const deconfig = "udhcpc: started, v1.37.0\nlease deconfig ip=none mask=none router=none dns=none\n";
    expect(leaseOf(`${deconfig}lease bound ip=1.2.3.4 mask=20 router=1.2.0.1 dns=1.2.0.1`)).toEqual({ ip: "1.2.3.4", mask: 20, router: "1.2.0.1" });
    expect(leaseOf(`${deconfig}lease bound ip=1.2.3.4 mask=20 router=none dns=none`)).toEqual({ ip: "1.2.3.4", mask: 20, router: null });
    expect(leaseOf(`${deconfig}udhcpc: no lease, failing`)).toBeNull();
  });

  it("gives one address, and tells dnsmasq to send no router when the lease has none", () => {
    const command = dhcpCommand("10.0.0.3", "none", 3600);
    expect(command).toContain("--dhcp-range=10.0.0.3,10.0.0.3,3600");
    // without this option, dnsmasq gives its own address as the router
    expect(command).toContain("--dhcp-option=option:router");
    expect(dhcpCommand("10.0.0.3", "10.0.0.2", 3600)).toContain("--dhcp-option=option:router,10.0.0.2");
  });

  it("stops a server by its process id, takes a zombie as stopped, and tells which server did not stop", async () => {
    // the server operates until the signal. Then it has the state
    const server = (state: string, first = "41 (radvd) S 1 1") => {
      const log: string[] = [];
      const exec = async (argv: readonly string[]) => {
        log.push(argv.join(" "));
        return argv.at(-1)!.endsWith(".pid") && argv[0] === "sh" ? "41\n" : argv.at(-1) === "/proc/41/stat" ? (log.includes("kill -TERM 41") ? state : first) : "";
      };
      return { exec, log };
    };
    for (const state of ["", "41 (radvd) Z 1 1"]) {
      const { exec, log } = server(state);
      await stopService(exec, "notices");
      expect([log[2], log.at(-1)]).toEqual(["kill -TERM 41", "rm -f /run/harness/notices.pid"]);
    }
    const ended = server("", "");
    await stopService(ended.exec, "notices");
    expect(ended.log.some((line) => line.startsWith("kill"))).toBe(false);
    await expect(stopService(server("41 (radvd) S 1 1").exec, "notices", 10)).rejects.toThrow("the service notices did not stop after 0.01 s");
    const none = async (argv: readonly string[]) => (argv[0] === "sh" ? "" : Promise.reject(new Error("no command")));
    await expect(stopService(none, "dhcp")).resolves.toBeUndefined();
  });

  it("tells that the client did not take the route of a router notice, or did not lose it", async () => {
    const router = async () => "";
    await expect(setNotices(router, async () => "", true, 10)).rejects.toThrow("the client has no default route of a router notice after 0.01 s");
    await expect(setNotices(router, async () => "default via fe80::1 proto ra", false, 10)).rejects.toThrow("the client still has the default route of a router notice after 0.01 s");
  });
});
