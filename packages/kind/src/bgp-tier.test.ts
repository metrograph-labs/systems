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
// This count is the rounds of the cases of an announcer. A round with a failed case is its last one.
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
  let failed: number | null = null;
  beforeAll(async () => {
    if (OUT !== undefined) mkdirSync(OUT, { recursive: true });
    lab = await openBgpLab({ announcer, code: { commit: git(["rev-parse", "HEAD"]), dirty: git(["status", "--porcelain", "--untracked-files=no"]) !== "" } });
  }, 1_200_000);
  afterAll(async () => {
    await lab?.close();
  }, 180_000);

  for (let round = 1; round <= ROUNDS; round += 1) for (const plan of PLANS)
    it(`${ROUNDS === 1 ? "" : `round ${round}: `}the policy ${plan.policy} with a preStop sleep of ${plan.preStop.value} s and a hold of ${plan.hold?.value ?? 0} s agrees with one trigger of the withdraw`, async (context) => {
      if (failed !== null && round > failed) context.skip();
      const record = await lab!.run(plan).catch((error: unknown) => {
        failed = round;
        throw error;
      });
      if (OUT !== undefined) writeFileSync(join(OUT, `bgp-${announcer}-${plan.policy}-${plan.preStop.value}-${plan.hold?.value ?? 0}${ROUNDS === 1 ? "" : `-${round}`}.json`), `${JSON.stringify(record, null, 2)}\n`);
      const lost = record.requests.filter((request) => !request.ok);
      const broken = record.streams.filter((stream) => !stream.ok);
      console.log(
        `${announcer}, ${plan.policy}, sleep ${plan.preStop.value} s, hold ${plan.hold?.value ?? 0} s: the route changed at ${record.withdrawn} ms, ${lost.length} new connections failed${lost.length === 0 ? "" : ` (${lost.at(0)!.t} to ${lost.at(-1)!.t} ms)`}, ${broken.length} of ${record.streams.length} responses broke, trigger ${triggersOf(record).join(" or ") || "none"}`,
      );
      console.log(`  before the run: ${JSON.stringify(record.check)}`);
      // a good drain prints its counters too, because a red one needs a comparison
      for (const [place, grown] of Object.entries(record.counters ?? {})) console.log(`  the counters of ${place}: ${JSON.stringify(grown)}`);
      for (const { t, message, connected, answered, pod } of lost) console.log(`  the connection of ${t} ms: ${message}, connect at ${connected} ms, answer at ${answered} ms from ${pod}`);
      const problems = bgpRecordProblems(record);
      if (problems.length > 0) {
        failed = round;
        console.log(`  the longest time between two starts: ${record.stallMs} ms`);
        const quiet = [...lost, ...broken].filter((each) => each.message === "timeout" || each.message === "open");
        for (const each of quiet) {
          console.log(`  the packets of the port ${each.port}:`);
          for (const { t, place, device, way, from, to, kind } of each.hops ?? []) console.log(`    ${t} ms, ${place} ${device} ${way}: ${kind} ${from} to ${to}`);
        }
      }
      expect(problems).toEqual([]);
    }, 600_000);
});
