import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { openMergePeer, type MergeEvent, type MergePeerOptions, type MergeTimers } from "./merge-peer.ts";
import { exchangeLaw, mergeLaw, type LogDocument } from "./merge.ts";

/**
 * One run of a merge after a partition, between two peers that are two programs. The caller gives the partition and its heal.
 * Thus the run is the same on the loopback of a test and between two sites (`merge-lab.ts`).
 *
 * The order of a run: the partition starts, and each peer ends its dead connection. Each peer then adds the same count of
 * edits to its own branch. The partition heals, and the run ends when the two documents are equal.
 */

/** The names of the two peers. The peer `a` opens the connection. */
export type MergeSite = "a" | "b";
const PEERS: readonly MergeSite[] = ["a", "b"];

/** The module of a document, and the name of its factory. The factory takes the name of the author. */
export interface DocumentModule {
  readonly module: string;
  readonly factory: string;
}

/** What the program of a peer gets. */
export interface MergeProgramConfig {
  readonly author: MergeSite;
  readonly at: MergePeerOptions["at"];
  readonly timers: MergeTimers;
  readonly document: DocumentModule;
}

/** One line of the program of a peer: an event of the peer, or the end of its edits. The digest is a SHA-256. */
export type MergeLine = MergeEvent | { readonly ev: "edited"; readonly t: number; readonly digest: string };

const now = (): number => Number(process.hrtime.bigint());
const EDIT_DIGITS = 9;

/** This function gives the text of an edit. Each one has the same length, thus the size of a branch follows from its count. */
export const editLine = (author: MergeSite, index: number): string => `${author} ${String(index).padStart(EDIT_DIGITS, "0")}`;

/**
 * This function is the program of a peer. Each line of its input is a count of edits, and each line of its output is a
 * `MergeLine`. The end of the input ends the program. Thus a parent with other rights can stop it.
 */
export const mergeProgram = async (config: MergeProgramConfig, input: Readable, out: Writable): Promise<void> => {
  const { module, factory } = config.document;
  const make = ((await import(module)) as Readonly<Record<string, unknown>>)[factory];
  if (typeof make !== "function") throw new Error(`${module} has no function ${factory}`);
  const document = make(config.author) as LogDocument;
  const digestOf = (text: string): string => createHash("sha256").update(text).digest("hex");
  const write = (line: MergeLine): void => void out.write(`${JSON.stringify(line)}\n`);
  const emit = (event: MergeEvent): void => write(event.digest === undefined ? event : { ...event, digest: digestOf(event.digest) });
  const peer = await openMergePeer({ document, at: config.at, timers: config.timers, emit });
  let edits = 0;
  try {
    for await (const line of createInterface({ input })) {
      const count = Number(line);
      if (!(Number.isSafeInteger(count) && count >= 0)) throw new RangeError(`${line} is not a count of edits`);
      for (const end = edits + count; edits < end; edits += 1) document.append(editLine(config.author, edits));
      peer.push();
      write({ ev: "edited", t: now(), digest: digestOf(document.digest()) });
    }
  } finally {
    await peer.close();
  }
};

/** The harness as the program of a peer imports it: the source in the workspace, and the build in a release. */
const HARNESS = createRequire(import.meta.url).resolve("@mark1russell7/harness");

/** The control: a document that does almost no work in a merge. */
export const CONTROL_DOCUMENT: DocumentModule = { module: HARNESS, factory: "logDocument" };

const SCRIPT = `const [harness, config] = process.argv.slice(1);
const { mergeProgram } = await import(harness);
await mergeProgram(JSON.parse(config), process.stdin, process.stdout);
`;

/** The options of a pair of peers. */
export interface MergePairOptions {
  /** The program that starts each peer, for example one that enters a network namespace. An empty list starts Node itself. */
  readonly wrap: Readonly<Record<MergeSite, readonly string[]>>;
  readonly at: Readonly<Record<MergeSite, MergePeerOptions["at"]>>;
  readonly timers: MergeTimers;
  readonly document?: DocumentModule;
}

/** The times of one peer in a run, in ms from the start of the heal, and the sizes that the law needs. */
export interface MergePeerReading {
  /** The end of the dead connection, from the start of the partition. */
  readonly closed: number;
  /** The count of the connections of this peer after the heal, and the time of the last one. */
  readonly opens: number;
  readonly open: number;
  /** The end of the merge that made the two documents equal, and its own time. */
  readonly merged: number;
  readonly work: number;
  /** The size of the update that this peer sent, in bytes. */
  readonly sent: number;
}

/** The reading of one run. */
export interface MergeReading {
  /** The count of the edits of each branch. */
  readonly edits: number;
  /** The time in ms that the command of the heal took. The heal is one instant in this time. */
  readonly healMs: number;
  /** This value is true when the two branches were different before the heal. */
  readonly branched: boolean;
  /** The count of the merges in the partition. A partition that cuts each route has none. */
  readonly early: number;
  readonly peers: Readonly<Record<MergeSite, MergePeerReading>>;
}

/** What a run needs: the size of the branches, the time of the partition with the two branches, and the fault. */
export interface MergeRun {
  readonly edits: number;
  readonly holdMs: number;
  cut(): Promise<unknown>;
  heal(): Promise<unknown>;
  /** This function operates in the partition, before the heal. */
  readonly inside?: () => Promise<unknown>;
}

/** An open pair of peers. */
export interface MergePair {
  /** This method does one run. It heals the partition also when a step fails. */
  run(run: MergeRun): Promise<MergeReading>;
  close(): Promise<void>;
}

/** Each step of a run gets this time in ms. */
const STEP_MS = 60_000;

/** This function starts the program of one peer, and collects its lines. */
const startPeer = (wrap: readonly string[], config: MergeProgramConfig) => {
  const [program, ...rest] = [...wrap, process.execPath, "--input-type=module", "-e", SCRIPT, HARNESS, JSON.stringify(config)];
  const child = spawn(program!, rest, { stdio: ["pipe", "pipe", "pipe"] });
  const lines: MergeLine[] = [];
  let errors = "";
  let ended: string | null = null;
  // the first line that is not a record. The document module or the wrapper wrote it
  let stray: string | null = null;
  createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      lines.push(JSON.parse(line) as MergeLine);
    } catch {
      stray ??= line.slice(0, 200);
    }
  });
  child.stderr.on("data", (chunk: Buffer) => (errors = (errors + chunk.toString()).slice(-2_000)));
  // a program that ended has no reader of its input
  child.stdin.on("error", () => undefined);
  const exit = new Promise<void>((resolve) => {
    child.on("error", (error) => {
      ended = error.message;
      resolve();
    });
    child.on("close", (code) => {
      ended ??= `the exit code ${code}`;
      resolve();
    });
  });
  return {
    lines,
    edit: (count: number) => child.stdin.write(`${count}\n`),
    problem: (): string | null => {
      if (stray !== null) return `the peer ${config.author} wrote a line that is not a record: ${stray}`;
      return ended === null ? null : `the peer ${config.author} ended with ${ended}: ${errors.trim()}`;
    },
    async close() {
      child.stdin.end();
      await exit;
    },
  };
};

const lastOf = (lines: readonly MergeLine[], kind: MergeLine["ev"]): MergeLine | undefined => lines.findLast((line) => line.ev === kind);

/** This function starts the two programs, and waits until they have one connection and equal documents. */
export const openMergePair = async ({ wrap, at, timers, document = CONTROL_DOCUMENT }: MergePairOptions): Promise<MergePair> => {
  const start = (site: MergeSite) => startPeer(wrap[site], { author: site, at: at[site], timers, document });
  const peers = { a: start("a"), b: start("b") };
  const close = async (): Promise<void> => void (await Promise.all(PEERS.map((site) => peers[site].close())));

  const until = async (what: string, done: () => boolean): Promise<void> => {
    const deadline = Date.now() + STEP_MS;
    while (!done()) {
      const problem = peers.a.problem() ?? peers.b.problem();
      if (problem !== null) throw new Error(problem);
      if (Date.now() > deadline) throw new Error(`no ${what} after ${STEP_MS} ms: ${JSON.stringify(PEERS.map((site) => peers[site].lines.slice(-4)))}`);
      await sleep(5);
    }
  };
  const digestOf = (site: MergeSite): string | undefined => peers[site].lines.findLast((line) => line.digest !== undefined)?.digest;
  /** This function tells if each peer merged on its last connection, and the two documents are equal. */
  const equal = (): boolean =>
    PEERS.every((site) => {
      const last = lastOf(peers[site].lines, "open");
      const merged = lastOf(peers[site].lines, "merged");
      return last !== undefined && merged !== undefined && merged.t > last.t;
    }) && digestOf("a") === digestOf("b");

  try {
    await until("first merge", equal);
  } catch (error) {
    await close();
    throw error;
  }

  return {
    async run({ edits, holdMs, cut, heal, inside }) {
      if (!Number.isSafeInteger(edits) || edits < 1) throw new RangeError(`${edits} edits make no branch. A run needs one edit or more in each peer.`);
      await until("equal documents before the partition", equal);
      const before = { a: peers.a.lines.length, b: peers.b.lines.length };
      const since = (site: MergeSite): readonly MergeLine[] => peers[site].lines.slice(before[site]);
      const cutAt = now();
      let healAt = 0;
      let healMs = 0;
      const closed = { a: 0, b: 0 };
      let branched = false;
      let early = 0;
      const heals = async (): Promise<void> => {
        healAt = now();
        await heal();
        healMs = (now() - healAt) / 1e6;
      };
      try {
        await cut();
        await until("end of the dead connection", () => PEERS.every((site) => lastOf(since(site), "close") !== undefined));
        for (const site of PEERS) {
          closed[site] = (lastOf(since(site), "close")!.t - cutAt) / 1e6;
          peers[site].edit(edits);
        }
        await until("branch in each peer", () => PEERS.every((site) => lastOf(since(site), "edited") !== undefined));
        await Promise.all([sleep(holdMs), inside?.()]);
        branched = digestOf("a") !== digestOf("b");
        early = PEERS.reduce((sum, site) => sum + since(site).filter((line) => line.ev === "merged").length, 0);
      } catch (error) {
        // a cut that failed can have its rules in place, thus it gets a heal too
        await heals().catch((second: unknown) => {
          throw new AggregateError([error, second], `the run failed, and then the heal failed: ${String(error)}; ${String(second)}`);
        });
        throw error;
      }
      await heals();
      await until("merge after the heal", equal);
      const ms = (t: number): number => (t - healAt) / 1e6;
      const reading = (site: MergeSite): MergePeerReading => {
        const lines = since(site).filter((line) => line.t > healAt);
        const merged = lines.findLast((line): line is MergeEvent => line.ev === "merged")!;
        const sent = lines.findLast((line): line is MergeEvent => line.ev === "sent")!;
        const opens = lines.filter((line) => line.ev === "open");
        return { closed: closed[site], opens: opens.length, open: ms(opens.at(-1)!.t), merged: ms(merged.t), work: merged.ms!, sent: sent.bytes! };
      };
      return { edits, healMs, branched, early, peers: { a: reading("a"), b: reading("b") } };
    },
    close,
  };
};

/** What a reading is compared with: the round trip of the route, the timers of the peers, and the time of the machine. */
export interface MergeExpectation {
  readonly trip: number;
  readonly timers: Pick<MergeTimers, "connectMs" | "retryMs">;
  /** The time in ms that the machine can add to the law: the schedule of the programs, and the window of TCP. */
  readonly slackMs: number;
}

/** The slack of a machine of the lab, in ms. It is two and a half round trips of the direct link. */
export const MERGE_SLACK_MS = 100;

const round = (ms: number): number => Math.round(ms * 10) / 10;

/** This function gives each difference between a reading and the law. An empty list means that the law holds. */
export const mergeReadingProblems = (reading: MergeReading, { trip, timers, slackMs }: MergeExpectation): string[] => {
  const { a, b } = reading.peers;
  const plan = { trip, ...timers, sent: { a: a.sent, b: b.sent }, merge: { a: a.work, b: b.work } };
  const law = mergeLaw(plan);
  const exchange = exchangeLaw(plan);
  const problems: string[] = [];
  if (!reading.branched) problems.push("the two documents were equal before the heal, thus the run has no merge");
  if (reading.early > 0) problems.push(`${reading.early} merges came in the partition`);
  for (const site of PEERS) {
    const { opens, open, merged } = reading.peers[site];
    if (opens !== 1) problems.push(`${site}: ${opens} connections after the heal, not 1`);
    const took = merged - open;
    if (took < exchange[site] || took > exchange[site] + slackMs) {
      problems.push(`${site}: the exchange took ${round(took)} ms, not ${round(exchange[site])} ms to ${round(exchange[site] + slackMs)} ms`);
    }
    // the heal is one instant in its command, thus the least counts from the start of the command and the most from its end
    const most = law[site].most + slackMs + reading.healMs;
    if (merged < law[site].least || merged > most) problems.push(`${site}: the documents were equal ${round(merged)} ms after the heal, not ${round(law[site].least)} ms to ${round(most)} ms`);
  }
  return problems;
};
