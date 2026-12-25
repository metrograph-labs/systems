import { FRR_IMAGE, host } from "./fabric.ts";
import type { FabricImage } from "./fabric-tier.ts";
import { harnessImage } from "./image.ts";
import { output } from "./lab.ts";
import type { MergeTimers } from "./merge-peer.ts";
import { MERGE_SLACK_MS, mergeReadingProblems, openMergePair, type DocumentModule, type MergeReading } from "./merge-run.ts";
import type { RecordCode } from "./pins.ts";
import { cutSite, detourAt, echoReplies, linkDrops, openSitesNetwork, restoreRules, shippedImage, until } from "./sites-lab.ts";
import { DETOUR_DEVICE, DIRECT_DEVICE, SITE_ADDRESS, SITE_LINKS, sitesPinProblems, type ReplicaSite } from "./sites.ts";
import { substrateHere, type Substrate } from "./substrate.ts";

/**
 * This file opens the lab of a merge after a partition. It has the network of the three sites (`sites.ts`) with no store, one peer
 * in site `a` and one in site `b`. The partition cuts the direct route and the route through `c` at the same time.
 *
 * Each peer is a program of the host in the network namespace of its site. Thus a document can come from each package that the
 * host has. The lab needs Docker, containerlab and sudo on a Linux host. Thus it operates only in CI, in the workflow `fabric.yml`.
 */

/** The format of a record of the lab of a merge. */
export const MERGE_RECORD_FORMAT = "harness-merge/1";

/** The timers of the peers. A try to connect ends before Linux sends its second SYN, which comes after 1 s. */
export const MERGE_TIMERS: MergeTimers = { connectMs: 500, retryMs: 100, beatMs: 200, silenceMs: 1_000 };

/** The two branches grow for this time in ms in the partition. */
const HOLD_MS = 2_000;
const PORT = 7_000;

/** The record of one run. */
export interface MergeRecord {
  readonly format: typeof MERGE_RECORD_FORMAT;
  /** The time of the start of the run, in ISO 8601. */
  readonly at: string;
  readonly code: RecordCode;
  readonly substrate: Substrate;
  readonly images: Readonly<Record<string, FabricImage>>;
  readonly containerlab: string;
  /** The version of Node of the two peers. */
  readonly node: string;
  /** The name of the factory of the document. */
  readonly document: string;
  readonly links: typeof SITE_LINKS;
  readonly timers: MergeTimers;
  /** The round trip in ms of an echo from `a` to `b` before the partition. */
  readonly trip: number;
  /** This record tells if an echo from `a` got a reply from each site in the partition. */
  readonly reached: Readonly<Record<ReplicaSite, boolean>>;
  /** The count of the packets that the partition dropped on each link of `a`. */
  readonly drops: Readonly<Record<"direct" | "detour", number>>;
  /** This value is true when a route of `a` or `b` moved in the run. */
  readonly moved: boolean;
  readonly reading: MergeReading;
}

/** An echo has at most this time in ms over the delay of its link. */
const ECHO_SLACK_MS = 10;

/** This function gives each problem of a record: its pins, its partition, and its times against the law. An empty list means that the law holds. */
export const mergeRecordProblems = (record: MergeRecord): string[] => {
  const problems = sitesPinProblems(record);
  const trip = SITE_LINKS.ab;
  for (const link of ["ab", "ac", "bc"] as const) if (record.links[link] !== SITE_LINKS[link]) problems.push(`the link ${link} has a delay of ${record.links[link]} ms, not ${SITE_LINKS[link]} ms`);
  if (record.trip < trip || record.trip > trip + ECHO_SLACK_MS) problems.push(`the round trip to b is ${record.trip} ms, not ${trip} ms`);
  for (const site of ["b", "c"] as const) if (record.reached[site]) problems.push(`site a got an echo from ${site} in the partition`);
  for (const [link, count] of Object.entries(record.drops)) if (count === 0) problems.push(`the partition dropped no packet on the ${link} link`);
  if (record.moved) problems.push("a route moved, thus the heal of the partition is not one instant");
  return [...problems, ...mergeReadingProblems(record.reading, { trip, timers: record.timers, slackMs: MERGE_SLACK_MS })];
};

/** An open lab of a merge. */
export interface MergeLab {
  /** This method does one run with a count of edits in each branch, and gives its record. */
  run(edits: number): Promise<MergeRecord>;
  close(): Promise<void>;
}

/** This function opens the lab. A document of a library comes from its module, and the default is the control. */
export const openMergeLab = async (options: { readonly code: RecordCode; readonly document?: DocumentModule }): Promise<MergeLab> => {
  const image = await harnessImage();
  const network = await openSitesNetwork("merge", image);
  try {
    const { sidecars, routes, node, echo } = network;
    /** This function gives the command that enters the network namespace of a site. */
    const enter = async (site: "a" | "b"): Promise<readonly string[]> => {
      const pid = Number((await host("docker", ["inspect", "-f", "{{.State.Pid}}", node(site)])).trim());
      if (!(Number.isSafeInteger(pid) && pid > 0)) throw new Error(`the host of site ${site} has no process`);
      return ["sudo", "nsenter", `--net=/proc/${pid}/ns/net`, "--"];
    };
    const pair = await openMergePair({
      wrap: { a: await enter("a"), b: await enter("b") },
      at: { a: { connect: PORT, host: SITE_ADDRESS.b }, b: { listen: PORT, host: SITE_ADDRESS.b } },
      timers: MERGE_TIMERS,
      ...(options.document === undefined ? {} : { document: options.document }),
    });
    const close = async (): Promise<void> => {
      await pair.close();
      await network.close();
    };
    // ping also ends with an error when no reply comes, thus the count of the replies gives the answer
    const reaches = async (site: ReplicaSite): Promise<boolean> =>
      echoReplies(await host("docker", ["exec", node("a"), "sh", "-c", `ping -c 2 -W 1 ${SITE_ADDRESS[site]} 2>&1 || true`])) > 0;
    const substrate = substrateHere("E3");
    return {
      async run(edits) {
        await until("the network of the sites", network.routesLack);
        const trip = await echo("b");
        const at = new Date().toISOString();
        const started = Number(process.hrtime.bigint());
        let reached = { b: true, c: true };
        let drops = { direct: 0, detour: 0 };
        const reading = await pair.run({
          edits,
          holdMs: HOLD_MS,
          cut: () => restoreRules(sidecars.a, cutSite("fail")),
          heal: () => restoreRules(sidecars.a, cutSite("heal")),
          async inside() {
            const [b, c] = await Promise.all([reaches("b"), reaches("c")]);
            reached = { b, c };
            const rules = await output(sidecars.a, ["iptables-save", "-c", "-t", "filter"]);
            drops = { direct: linkDrops(rules, DIRECT_DEVICE), detour: linkDrops(rules, DETOUR_DEVICE) };
          },
        });
        return {
          format: MERGE_RECORD_FORMAT,
          at,
          code: options.code,
          substrate,
          images: { harness: shippedImage("harness", image), frr: { tag: FRR_IMAGE } },
          containerlab: network.containerlab,
          node: process.version,
          document: options.document?.factory ?? "logDocument",
          links: SITE_LINKS,
          timers: MERGE_TIMERS,
          trip,
          reached,
          drops,
          moved: (["a", "b"] as const).some((site) => detourAt(routes, site, started) !== null),
          reading,
        };
      },
      close,
    };
  } catch (error) {
    await network.close();
    throw error;
  }
};
