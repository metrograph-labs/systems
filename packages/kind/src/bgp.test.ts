import { frrConf } from "@mark1russell7/harness";
import { describe, expect, it } from "vitest";
import type { BgpRecord, BgpStream, DrainPlan, WithdrawTrigger } from "./bgp.ts";
import {
  BGP_FABRIC,
  BGP_LINKS,
  BGP_ROUTER,
  BGP_VIP,
  PROPAGATE_MS,
  UNREADY_MS,
  WITHDRAW_TRIGGERS,
  bgpPod,
  bgpRecordProblems,
  bgpServiceObjects,
  bgpTopology,
  drainOf,
  drainProblems,
  kubeVipBgpObjects,
  metallbBgpObjects,
  triggersOf,
} from "./bgp.ts";
import { bgpClientLines, withdrawnAt } from "./bgp-lab.ts";

const WORKERS = ["bgp-worker", "bgp-worker2"] as const;
const s = (value: number) => ({ value, unit: "s" }) as const;
const local = (preStop: number): DrainPlan => ({ policy: "Local", preStop: s(preStop) });
const cluster = (preStop: number): DrainPlan => ({ policy: "Cluster", preStop: s(preStop) });

/** This function makes the record that a prediction gives: a request each 100 ms, and three long responses of each pod. */
const drainRecord = (plan: DrainPlan, trigger: WithdrawTrigger): BgpRecord => {
  const preStopMs = plan.preStop.value * 1000;
  const { withdraw, refused, broken } = drainOf(plan, trigger);
  const withdrawn = withdraw === null ? null : withdraw.lo + 400;
  const requests = Array.from({ length: 150 }, (_, at) => (at - 30) * 100).map((t) => {
    const lost = refused !== null && t >= preStopMs && t < (withdrawn ?? refused.hi - 1_000) && t % 200 === 0;
    return { t, ok: !lost, pod: lost ? null : "web-2", message: lost ? "timeout" : null };
  });
  const stream = (pod: string): BgpStream =>
    pod === "web-1" && broken !== null ? { end: withdrawn! + 100, ok: false, pod, message: "ECONNRESET" } : { end: 10_500, ok: true, pod, message: null };
  return {
    format: "kind-bgp/1",
    at: "2026-12-22T00:00:00.000Z",
    code: { commit: "0".repeat(40), dirty: false },
    announcer: "metallb",
    policy: plan.policy,
    preStopMs,
    drained: "web-1",
    withdrawn,
    requests,
    streams: ["web-1", "web-2", "web-1", "web-2", "web-1", "web-2"].map(stream),
  };
};

describe("the law of a drain behind a VIP of BGP", () => {
  it("breaks the open connections of the policy Local at each preStop sleep and for each trigger", () => {
    for (const trigger of WITHDRAW_TRIGGERS) for (const preStop of [0, 1, 5, 30]) expect(drainOf(local(preStop), trigger).broken).not.toBeNull();
  });

  it("keeps the open connections of the policy Cluster, because no route changes", () => {
    for (const trigger of WITHDRAW_TRIGGERS) for (const preStop of [0, 5]) expect(drainOf(cluster(preStop), trigger)).toMatchObject({ withdraw: null, broken: null });
  });

  it("saves new connections with a preStop sleep only when the withdraw follows the deletion", () => {
    expect(drainOf(local(5), "deletion").refused).toBeNull();
    expect(drainOf(local(0), "deletion").refused).toEqual({ lo: 0, hi: PROPAGATE_MS });
    for (const preStop of [0, 5, 30]) expect(drainOf(local(preStop), "stop").refused).toEqual({ lo: preStop * 1000, hi: preStop * 1000 + UNREADY_MS + PROPAGATE_MS });
    expect(drainOf(cluster(5), "stop").refused).toBeNull();
    expect(drainOf(cluster(0), "stop").refused).toEqual({ lo: 0, hi: PROPAGATE_MS });
  });

  it("has no trigger and no sleep that saves the new and the open connections of the policy Local", () => {
    for (const trigger of WITHDRAW_TRIGGERS)
      for (let preStop = 0; preStop <= 60; preStop += 1) {
        const { refused, broken } = drainOf(local(preStop), trigger);
        expect(refused === null && broken === null).toBe(false);
      }
  });
});

describe("the record of a drain", () => {
  it("has no problem against its own prediction", () => {
    for (const plan of [local(0), local(5), cluster(0), cluster(5)])
      for (const trigger of WITHDRAW_TRIGGERS) {
        expect(drainProblems(drainRecord(plan, trigger), trigger)).toEqual([]);
        expect(bgpRecordProblems(drainRecord(plan, trigger))).toEqual([]);
      }
  });

  it("names the trigger of an announcer when the sleep is longer than the propagation", () => {
    for (const trigger of WITHDRAW_TRIGGERS) expect(triggersOf(drainRecord(local(5), trigger))).toEqual([trigger]);
    // with no sleep the two events are at one time, thus the record cannot tell them apart
    expect(triggersOf(drainRecord(local(0), "deletion"))).toEqual(WITHDRAW_TRIGGERS);
  });

  it("refuses each run that the law does not permit", () => {
    const record = drainRecord(local(5), "deletion");
    const lost = { t: 8_000, ok: false, pod: null, message: "timeout" };
    const cut = { end: 9_900, ok: false, pod: "web-2", message: "ECONNRESET" };
    expect(bgpRecordProblems({ ...record, requests: [...record.requests, lost] })).toContain("deletion: a new connection failed at 8000 ms: timeout");
    expect(bgpRecordProblems({ ...record, streams: [...record.streams, cut] })).toContain("deletion: a response of web-2 broke at 9900 ms: ECONNRESET");
    expect(bgpRecordProblems({ ...record, streams: [...record.streams, { ...cut, pod: "web-1" }] })).toContain("deletion: a response of web-1 broke at 9900 ms, not in 0 to 3000 ms");
    expect(bgpRecordProblems({ ...record, streams: [...record.streams, { ...cut, pod: "web-1", ok: true }] })).toContain("deletion: a response of web-1 went to its end at 9900 ms, after the withdraw");
    expect(bgpRecordProblems({ ...record, withdrawn: null })).toContain("deletion: the route did not change");
    expect(bgpRecordProblems({ ...record, withdrawn: 3_500 })).toContain("deletion: the route changed at 3500 ms, not in 0 to 2000 ms");
    expect(bgpRecordProblems({ ...drainRecord(cluster(5), "stop"), withdrawn: 90 })).toContain("stop: the route changed at 90 ms, and the policy Cluster keeps it");
  });

  it("refuses a run that tests nothing", () => {
    const record = drainRecord(local(5), "stop");
    expect(bgpRecordProblems({ ...record, streams: [], requests: [] })).toEqual([
      "0 long responses came from the pod web-1, not 2 or more",
      "0 long responses came from the other pod, not 2 or more",
      "no request had an answer before the deletion",
    ]);
  });
});

describe("the plan of the lab", () => {
  it("gives the router one session to each worker, and the two paths at the same cost", () => {
    const conf = frrConf(BGP_ROUTER, BGP_FABRIC);
    for (const link of BGP_LINKS) expect(conf).toContain(` neighbor ${link.worker} remote-as 64501`);
    expect(conf).toContain("maximum-paths 2");
    expect(conf).not.toContain("bfd");
  });

  it("links each worker of kind to the router as an external container", () => {
    const text = bgpTopology("lab", "/tmp/lab", { router: "frr", client: "node" }, WORKERS);
    expect(text).toContain('    bgp-worker:\n      kind: ext-container\n    bgp-worker2:\n      kind: ext-container\n');
    expect(text).toContain('endpoints: ["tor:eth1", "bgp-worker:eth1"]');
    expect(text).toContain('endpoints: ["tor:eth2", "bgp-worker2:eth1"]');
    expect(text).toContain("fib_multipath_hash_policy: 3");
  });

  it("gives each worker its own peer in the two announcers", () => {
    const peers = (metallbBgpObjects(WORKERS) as Array<{ kind: string; spec: { peerAddress?: string; nodeSelectors?: unknown } }>).filter((object) => object.kind === "BGPPeer");
    expect(peers.map((peer) => peer.spec.peerAddress)).toEqual(["10.91.1.1", "10.91.2.1"]);
    expect(peers[1]!.spec.nodeSelectors).toEqual([{ matchLabels: { "kubernetes.io/hostname": "bgp-worker2" } }]);
    const daemons = JSON.stringify(kubeVipBgpObjects("kube-vip:test", WORKERS));
    for (const link of BGP_LINKS) expect(daemons).toContain(`{"name":"bgp_peeraddress","value":"${link.router}"}`);
    expect(daemons).toContain('{"name":"vip_arp","value":"false"}');
  });

  it("gives the Service its policy, and a pod its sleep only when it has one", () => {
    expect(bgpServiceObjects("Local").at(-1)).toMatchObject({ kind: "Service", spec: { type: "LoadBalancer", externalTrafficPolicy: "Local" } });
    expect(bgpPod("web-1", "bgp-worker", "web", s(5))).toMatchObject({ spec: { nodeName: "bgp-worker", containers: [{ lifecycle: { preStop: { sleep: { seconds: 5 } } } }] } });
    expect(JSON.stringify(bgpPod("web-1", "bgp-worker", "web", s(0)))).not.toContain("lifecycle");
  });
});

describe("the reading of the lab", () => {
  it("gives the times of the client from the deletion", () => {
    const text = [
      { ev: "request", t: 1e9, end: 1.01e9, ok: true, pod: "web-1", message: null },
      { ev: "stream", t: 0.5e9, end: 3e9, ok: false, pod: "web-1", message: "ECONNRESET" },
    ].map((line) => JSON.stringify(line));
    expect(bgpClientLines(`${text.join("\n")}\n`, 2e9)).toEqual({
      requests: [{ t: -1000, ok: true, pod: "web-1", message: null }],
      streams: [{ end: 1000, ok: false, pod: "web-1", message: "ECONNRESET" }],
    });
  });

  it("gives the first change of the route to the VIP after the deletion", () => {
    const routes = [{ t: 5, prefix: BGP_VIP }, { t: 12, prefix: "10.90.0.0/24" }, { t: 15, prefix: `${BGP_VIP}/32` }, { t: 20, prefix: BGP_VIP }];
    expect(withdrawnAt(routes, 10)).toBe(15);
    expect(withdrawnAt(routes, 30)).toBeNull();
  });
});
