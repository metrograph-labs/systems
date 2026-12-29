import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BgpAnnouncer, DrainPlan } from "./bgp.ts";
import { bgpRecordProblems, triggersOf } from "./bgp.ts";
import type { BgpLab } from "./bgp-lab.ts";
import { openBgpLab } from "./bgp-lab.ts";

// The lab needs Docker, containerlab and sudo on a Linux host, thus these cases start only with KIND_BGP=1.
const RUN = process.env["KIND_BGP"] === "1";
const OUT = process.env["KIND_BGP_OUT"];
// This count is the times that the cases of an announcer repeat. The repeats of an announcer end at its first failed case.
const ROUNDS = Number(process.env["KIND_BGP_ROUNDS"] ?? 1);
const git = (args: readonly string[]): string => execFileSync("git", [...args], { encoding: "utf8" }).trim();

const ANNOUNCERS: readonly BgpAnnouncer[] = ["metallb", "kube-vip"];
const PLANS: readonly DrainPlan[] = [
  { policy: "Local", preStop: { value: 5, unit: "s" } },
  { policy: "Local", preStop: { value: 0, unit: "s" } },
  // the hold is longer than the probe and the propagation, thus the route goes while the listener is open (O31)
  { policy: "Local", preStop: { value: 0, unit: "s" }, hold: { value: 5, unit: "s" } },
  { policy: "Cluster", preStop: { value: 5, unit: "s" } },
];

describe.skipIf(!RUN).each(ANNOUNCERS)("the drain of a pod behind a BGP VIP of %s (KIND_BGP=1)", (announcer) => {
  let lab: BgpLab | undefined;
  let failed = false;
  beforeAll(async () => {
    if (OUT !== undefined) mkdirSync(OUT, { recursive: true });
    lab = await openBgpLab({ announcer, code: { commit: git(["rev-parse", "HEAD"]), dirty: git(["status", "--porcelain", "--untracked-files=no"]) !== "" } });
    // for one run: a fault that the check of the paths must find. One path of the four of the policy Cluster gets no SYN.
    if (announcer === "kube-vip") execFileSync("docker", ["exec", "bgp-kube-vip-worker", "iptables", "-I", "FORWARD", "-o", "eth0", "-p", "tcp", "--dport", "8080", "--syn", "-j", "DROP"]);
  }, 1_200_000);
  afterAll(async () => {
    await lab?.close();
  }, 180_000);

  for (let round = 1; round <= ROUNDS; round += 1) for (const plan of announcer === "kube-vip" ? PLANS.slice(-1) : PLANS)
    it(`round ${round}: the policy ${plan.policy} with a preStop sleep of ${plan.preStop.value} s and a hold of ${plan.hold?.value ?? 0} s agrees with one trigger of the withdraw`, async (context) => {
      if (failed) context.skip();
      const record = await lab!.run(plan).catch((error: unknown) => {
        failed = true;
        throw error;
      });
      if (OUT !== undefined) writeFileSync(join(OUT, `bgp-${announcer}-${plan.policy}-${plan.preStop.value}-${plan.hold?.value ?? 0}-${round}.json`), `${JSON.stringify(record, null, 2)}\n`);
      const lost = record.requests.filter((request) => !request.ok);
      const broken = record.streams.filter((stream) => !stream.ok);
      console.log(
        `${announcer}, ${plan.policy}, sleep ${plan.preStop.value} s, hold ${plan.hold?.value ?? 0} s: the route changed at ${record.withdrawn} ms, ${lost.length} new connections failed (${lost.at(0)?.t} to ${lost.at(-1)?.t} ms), ${broken.length} of ${record.streams.length} responses broke, trigger ${triggersOf(record).join(" or ") || "none"}`,
      );
      console.log(`  before the run: ${JSON.stringify(record.check)}`);
      for (const { t, message, connected, answered, pod } of lost) console.log(`  the connection of ${t} ms: ${message}, connect at ${connected} ms, answer at ${answered} ms from ${pod}`);
      const problems = bgpRecordProblems(record);
      if (problems.length > 0) {
        failed = true;
        console.log(`  the longest time between two starts: ${record.stallMs} ms`);
        for (const [place, grown] of Object.entries(record.counters ?? {})) console.log(`  the counters of ${place}: ${JSON.stringify(grown)}`);
        const quiet = [...lost, ...broken].filter((each) => each.message === "timeout" || each.message === "open");
        for (const each of quiet) {
          console.log(`  the packets of the port ${each.port}:`);
          for (const { t, place, device, way, from, to, kind } of each.hops ?? []) console.log(`    ${t} ms, ${place} ${device} ${way}: ${kind} ${from} to ${to}`);
        }
      }
      expect(problems).toEqual([]);
    }, 600_000);
});
