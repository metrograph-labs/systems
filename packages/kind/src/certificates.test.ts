import { describe, expect, it } from "vitest";
import type { KindCell, KindRun } from "./cell.ts";
import { cellOf } from "./cells.fixture.ts";
import { CA_BACKDATE, certificateProblem } from "./certificates.ts";
import type { LeafCertificate } from "./istio.ts";
import type { Line } from "./observe.ts";
import { checkRun, judgeKind } from "./verdict.ts";

const s = (value: number) => ({ value, unit: "s" });
const IDENTITY = "spiffe://cluster.local/ns/lab/sa/default";

/** This function gives a cell of a certificate expiry, whose ztunnel has this environment. */
const expiry = (ztunnel: Readonly<Record<string, string>> = { SECRET_TTL: "600s" }): KindCell => ({
  ...cellOf("certificate-expiry"),
  template: "T15",
  stack: "grpc",
  mesh: { flavor: "ambient", mode: "ambient", ztunnel },
  trigger: { kind: "certificate-expiry", hold: s(630) },
  prediction: { kind: "ends", from: "fault", band: null, why: "no socket ends" },
});

/** This function gives a leaf of a pod with this validity, in seconds. The validity of a real leaf of 600 s is 720 s. */
const leaf = (validity: number, pod = "ztunnel-a"): LeafCertificate => {
  const from = Date.parse("2026-12-31T21:16:37Z");
  const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");
  return { pod, identity: IDENTITY, state: "Available", from: iso(from), to: iso(from + validity * 1000) };
};
const initial: LeafCertificate = { pod: "ztunnel-b", identity: IDENTITY, state: "Initializing", from: null, to: null };
const read = (t: number, certificates: readonly LeafCertificate[]): Line => ({ ev: "certificates", t, t1: t + 10, certificates });
const failed = (t: number): Line => ({ ev: "certificates", t, t1: t + 10, error: "the port-forward ended" });

const request = (t: number): Line => ({ ev: "req", t, d: 2, o: "ok", p: "client-1", n: "w1", b: "lab-a", lp: 40000 });
const runOf = (lines: readonly Line[]): KindRun => ({
  env: 0,
  index: 0,
  warmup: false,
  void: null,
  start: 1000,
  end: 700_000,
  acts: { fault: 5000, heal: 635_000, resume: null },
  target: null,
  paused: null,
  replicas: [],
  dropped: {},
  lines: [request(4000), request(640_000), ...lines],
});

describe("the lifetime of the workload certificates of a run", () => {
  it("is the SECRET_TTL of the cell after the backdate of the CA", () => {
    expect(CA_BACKDATE).toEqual(s(120));
    const run = runOf([read(5000, [leaf(720), leaf(720, "ztunnel-b")]), read(635_000, [leaf(720)])]);
    expect(certificateProblem(expiry(), run)).toBeNull();
    expect(checkRun(expiry(), run)).toMatchObject({ ok: true });
    expect(judgeKind(expiry(), [run]).decision).toBe("holds");
  });

  it("fails the run and the cell when a leaf has another lifetime, at the fault or at the heal", () => {
    // ztunnel without SECRET_TTL asks for 24 h: the cell did not set what its prediction needs
    const day = runOf([read(5000, [leaf(720), leaf(86_520, "ztunnel-b")]), read(635_000, [leaf(720)])]);
    expect(checkRun(expiry(), day)).toMatchObject({ ok: false, why: `the certificate of ${IDENTITY} on ztunnel-b has a lifetime of 86400 s, not the 600 s of the cell` });
    expect(judgeKind(expiry(), [day]).decision).toBe("fails");
    const late = runOf([read(5000, [leaf(720)]), read(635_000, [leaf(719)])]);
    expect(certificateProblem(expiry(), late)).toMatch(/lifetime of 599 s, not the 600 s/);
  });

  it("fails a run with no evidence at the fault, and accepts a failed read at the heal", () => {
    expect(certificateProblem(expiry(), runOf([]))).toBe("the run has no read of the certificates at the fault");
    expect(certificateProblem(expiry(), runOf([failed(5000), read(635_000, [leaf(720)])]))).toBe("the read of the certificates at the fault failed: the port-forward ended");
    expect(certificateProblem(expiry(), runOf([read(5000, [initial]), read(635_000, [leaf(720)])]))).toBe("no ztunnel had a certificate at the fault");
    expect(certificateProblem(expiry(), runOf([read(5000, [leaf(720), initial]), failed(635_000)]))).toBeNull();
  });

  it("fails a run of a cell that gives no lifetime in seconds", () => {
    const run = runOf([read(5000, [leaf(720)])]);
    for (const ztunnel of [{}, { SECRET_TTL: "10m" }]) expect(certificateProblem(expiry(ztunnel), run)).toMatch(/gives no SECRET_TTL of ztunnel in seconds/);
  });

  it("keeps the reason of a run that also disagrees with its prediction", () => {
    const closed: Line = { ev: "sock", what: "close", t: 6000, p: "client-1" };
    const run = runOf([read(5000, [leaf(820)]), closed]);
    const alone = checkRun(expiry(), runOf([read(5000, [leaf(720)]), closed]));
    expect(alone.ok).toBe(false);
    expect(checkRun(expiry(), run).why).toBe(`${alone.why}, and the certificate of ${IDENTITY} on ztunnel-a has a lifetime of 700 s, not the 600 s of the cell`);
  });

  it("reads no certificate of a run of another trigger", () => {
    const idle: KindCell = { ...expiry(), trigger: { kind: "idle", hold: s(330) } };
    expect(certificateProblem(idle, runOf([]))).toBeNull();
  });
});
