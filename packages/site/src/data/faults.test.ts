import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import faults from "./faults-2026-12-07.json";

const cell = (name: string) => {
  const found = faults.cells.find((each) => each.name === name);
  if (found === undefined) throw new Error(`no cell ${name}`);
  return found;
};
const band = (name: string) => {
  const { verdict } = cell(name);
  return verdict.band === null ? null : [verdict.band.low, verdict.band.high];
};
const predicted = (name: string) => {
  const { prediction } = cell(name);
  return [prediction.low, prediction.high];
};
const median = (name: string) => cell(name).verdict.median;
const outcomes = (name: string) => [...new Set(cell(name).runs.map((run) => run.outcome))];

describe("the copy of the network-fault cells holds the figures of their runs", () => {
  it("has the 47 cells of T01 at one commit, on Linux 7.0 at HZ 1000: 39 hold, 8 are measurements, and none fails", () => {
    expect([faults.topology, faults.commit, faults.kernel, faults.hz, faults.target]).toEqual(["T01", "655644d213f93539a404309ea1c1c86084ba5d18", "7.0.0", 1000, "redis:7.4"]);
    // the noise of this copy is 4 ms, thus each band is 3 ms wider at each end than its prediction
    expect(faults.noise).toBe(0.004);
    expect(faults.cells).toHaveLength(47);
    expect(faults.cells.filter((each) => each.verdict.decision === "holds")).toHaveLength(39);
    expect(faults.cells.filter((each) => each.verdict.decision === "measured")).toHaveLength(8);
    expect(faults.cells.filter((each) => each.prediction.kind === "measured")).toHaveLength(8);
    expect(faults.cells.filter((each) => !["holds", "measured"].includes(each.verdict.decision))).toEqual([]);
  });

  it("has 11 runs for each cell, and each run counted", () => {
    expect(faults.cells.every((each) => each.runs.length === 11)).toBe(true);
    expect(faults.cells.reduce((sum, each) => sum + each.verdict.counted, 0)).toBe(517);
    expect(faults.cells.filter((each) => each.verdict.voided > 0 || each.runs.some((run) => run.void !== null))).toEqual([]);
  });

  it("groups the cells by their manifestation and their position", () => {
    const count = (key: "manifestation" | "position", value: string) =>
      faults.cells.filter((each) => each[key] === value).length;
    expect(count("manifestation", "blackhole")).toBe(7);
    expect(count("manifestation", "unreachable-host")).toBe(7);
    expect(count("manifestation", "netem")).toBe(8);
    expect(count("manifestation", "stall")).toBe(5);
    expect(count("position", "client idle")).toBe(8);
    expect(count("position", "server reply in flight")).toBe(5);
  });

  it("gives up on a host unreachable in 3.12 s, where a black hole takes 6.18 s (RFC 6069)", () => {
    expect(band("client in flight, unreachable-host, tcp_retries2 = 3")).toEqual([2.996, 3.333]);
    expect(predicted("client in flight, unreachable-host, tcp_retries2 = 3")).toEqual([3, 3.329]);
    expect(median("client in flight, unreachable-host, tcp_retries2 = 3")).toBe(3.12);
    expect(median("client in flight, unreachable-net, tcp_retries2 = 3")).toBe(3.119997);
    expect(band("client in flight, blackhole, tcp_retries2 = 3")).toEqual([2.996, 6.42]);
    expect(predicted("client in flight, blackhole, tcp_retries2 = 3")).toEqual([3, 6.416]);
    // the page: "approximately 3.12 s, not 6.17 s as in a black hole"
    expect(median("client in flight, blackhole, tcp_retries2 = 3")).toBe(6.168008);
    expect(median("client in flight, unreachable-host, tcp_retries2 = 5")).toBe(12.687991);
    expect(median("client in flight, blackhole, tcp_retries2 = 5")).toBe(12.848009);
  });

  it("ends each give-up with the errno of its ICMP, and an idle connection with ETIMEDOUT", () => {
    expect(outcomes("client in flight, unreachable-host, tcp_retries2 = 3")).toEqual(["EHOSTUNREACH"]);
    expect(outcomes("client in flight, unreachable-net, tcp_retries2 = 3")).toEqual(["ENETUNREACH"]);
    expect(outcomes("client in flight, unreachable-port, tcp_retries2 = 3")).toEqual(["ECONNREFUSED"]);
    expect(outcomes("client in flight, unreachable-admin, tcp_retries2 = 3")).toEqual(["EHOSTUNREACH"]);
    expect(median("client in flight, unreachable-port, tcp_retries2 = 3")).toBe(6.151987);
    for (const code of ["host", "net", "port", "admin"])
      expect(outcomes(`client idle, unreachable-${code}`)).toEqual(["ETIMEDOUT"]);
    expect(median("client idle, unreachable-host")).toBe(11.436172);
  });

  it("detects a FIN in less than 50 µs, and the latency moves the give-up", () => {
    // the page: "after a median of 42 µs to 48 µs"
    expect(["client idle, fin", "client in flight, fin, tcp_retries2 = 3", "server idle, fin"].map(median)).toEqual([0.000046, 0.000048, 0.000042]);
    expect(outcomes("client idle, fin")).toEqual(["EOF"]);
    // the page: "6.168 s with no latency, 3.168 s at 20 ms and 4.272 s at 100 ms"
    expect(median("client in flight, blackhole, tcp_retries2 = 3, 20 ms latency")).toBe(3.168006);
    expect(median("client in flight, blackhole, tcp_retries2 = 3, 100 ms latency")).toBe(4.271994);
    expect(band("client in flight, blackhole, tcp_retries2 = 3, 100 ms latency")).toEqual([2.996, 8.524]);
  });

  it("gives the measurement-only cells no band, and keeps the replies of each run", () => {
    const measured = faults.cells.filter((each) => each.prediction.kind === "measured");
    expect(measured.map((each) => each.manifestation)).toEqual(Array(8).fill("netem"));
    expect(measured.every((each) => each.verdict.band === null && each.prediction.low === null)).toBe(true);
    // a stream of PINGs has 100 replies in each run, and a stream of GET requests for 256 KiB has 10
    const long = (each: (typeof measured)[number]) => each.name.includes("a 256 KiB reply");
    expect(measured.filter(long).map((each) => each.name.replace("client stream, a 256 KiB reply, netem ", ""))).toEqual(["delay 10ms reorder 25% 50%", "duplicate 10%", "loss 5%", "corrupt 5%"]);
    for (const each of measured) expect(each.runs.every((run) => run.replies?.count === (long(each) ? 10 : 100))).toBe(true);
    expect(median("client stream, netem loss 5%")).toBe(0.000107);
    expect(median("client stream, a 256 KiB reply, netem loss 5%")).toBe(0.001556);
    expect(cell("client stream, a 256 KiB reply, netem delay 10ms reorder 25% 50%").verdict.why).toMatch(/got 626 DSACKs, sent 547 fast retransmissions, saw 197 reorderings, and its reordering degree went to 180. /);
  });

  it("gives the figures of the netem cells as the page gives them", () => {
    const slowest = (name: string) => cell(name).runs.map((run) => run.replies?.slowest ?? Number.NaN);
    const medians = (name: string) => cell(name).runs.map((run) => run.replies?.median ?? Number.NaN);
    // "the median reply of each run is shorter than 0.16 ms. But the slowest reply of each run took 0.21 s or more"
    for (const name of ["client stream, netem loss 5%", "client stream, netem loss 20%", "client stream, netem corrupt 5%"]) {
      expect(Math.min(...slowest(name))).toBeGreaterThanOrEqual(0.21);
      expect(Math.max(...medians(name))).toBeLessThan(0.00016);
    }
    // "the median reply of each run took 3.01 ms at most", "313 fast retransmissions", "Only 3 runs had a reply of 0.2 s or more"
    const loss = "client stream, a 256 KiB reply, netem loss 5%";
    expect(Math.max(...medians(loss))).toBe(0.0030145);
    expect(cell(loss).verdict.why).toContain("sent 313 fast retransmissions");
    expect(slowest(loss).filter((each) => each >= 0.2)).toHaveLength(3);
    // "Under corruption, no run had such a reply, and the slowest reply took 4.8 ms"
    expect(Math.max(...slowest("client stream, a 256 KiB reply, netem corrupt 5%"))).toBe(0.004833);
    // "The median reply took 0.54 ms, and the slowest of all took 1.9 ms. The server got 1,722 DSACKs"
    const duplicate = "client stream, a 256 KiB reply, netem duplicate 10%";
    expect([median(duplicate), Math.max(...slowest(duplicate))]).toEqual([0.000538, 0.001921]);
    expect(cell(duplicate).verdict.why).toContain("got 1722 DSACKs");
    // "The replies took 10.3 ms to 392 ms, with a median of 71 ms"
    const reorder = "client stream, a 256 KiB reply, netem delay 10ms reorder 25% 50%";
    expect([Math.min(...cell(reorder).runs.map((run) => run.replies?.fastest ?? Number.NaN)), Math.max(...slowest(reorder)), median(reorder)]).toEqual([0.010334, 0.392458, 0.070794]);
  });

  it("has no cell of a rerun", () => {
    expect(faults.cells.filter((each) => each.firstRun !== null)).toEqual([]);
  });

  it("names no machine: no boot id, image digest, container, namespace inode, user or path", () => {
    // the commit of the code is the one long hex string that the copy can name
    const text = readFileSync(new URL("./faults-2026-12-07.json", import.meta.url), "utf8").replace(faults.commit, "");
    expect(text).not.toMatch(/boot_id|sha256|digest|netns|inode|cookie|container|docker|[0-9a-f]{12,}/i);
    expect(text).not.toMatch(/@|[A-Za-z]:[\\/]|\\\\|\/(home|Users|tmp|var|mnt)\/|AppData|WSL|microsoft/i);
  });
});
