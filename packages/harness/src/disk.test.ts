import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DiskFault } from "@mark1russell7/rigor-chaos";
import { STOP_ENV, parseProgress, stopOrderOf } from "@mark1russell7/rigor-testkit/stop";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DISK_RECORD_FORMAT,
  DISK_TIER_KINDS,
  diskLayerCommand,
  diskRecordProblems,
  diskSubjectProblems,
  diskTornCommand,
  folderDigest,
  folderPackages,
  openDiskLab,
  runDiskFault,
  type DiskLab,
  type DiskRecord,
  type DiskSubject,
} from "./disk.ts";
import type { BuildRecord } from "./image.ts";
import { DIRTY } from "./pins.ts";

/**
 * The disk tier on Docker, opt-in: `HARNESS_DISK=1`. It needs Docker and privileged containers, thus only the workflow
 * `disk.yml` starts it. `HARNESS_DISK_OUT` names a folder for the record of each case.
 */
const RUN = process.env["HARNESS_DISK"] === "1";
const OUT = process.env["HARNESS_DISK_OUT"] || undefined;

/** The self-test subject: a writer that writes each line to one file with an fsync, and to a second file with none. */
const FOLDER = fileURLToPath(new URL("./disk-subject", import.meta.url));
const TESTKIT = "@mark1russell7/rigor-testkit";
const SUBJECT: DiskSubject = {
  name: "self-test",
  folder: FOLDER,
  writer: ["node", "/opt/subject/writer.mts"],
  check: ["node", "/opt/subject/check.mts"],
  tornFile: "synced.log",
};

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const TAG = "loom-harness-lazyfs:0123456789ab";
const BUILD: BuildRecord = { tag: TAG, bases: [`node:24.21.0-bookworm-slim@sha256:${"a".repeat(64)}`], locks: {}, versions: {} };

const folders: string[] = [];
const folderWith = (files: Readonly<Record<string, string>>): string => {
  const folder = mkdtempSync(join(tmpdir(), "harness-disk-"));
  folders.push(folder);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(folder, path, ".."), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
  return folder;
};
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

/**
 * This function gives a copy of the subject folder with the entry `/stop-point` of rigor-testkit in its `node_modules`.
 * The entry imports only modules of Node.js, thus the container needs no more files than its built file and a
 * `package.json`. That `package.json` keeps the version of the installed package, and the record names it.
 */
const subjectFolder = (): string => {
  const folder = mkdtempSync(join(tmpdir(), "harness-disk-"));
  folders.push(folder);
  cpSync(FOLDER, folder, { recursive: true });
  const built = fileURLToPath(import.meta.resolve(`${TESTKIT}/stop-point`));
  const { version } = JSON.parse(readFileSync(join(built, "..", "..", "package.json"), "utf8")) as { readonly version: string };
  const copy = join(folder, "node_modules", TESTKIT);
  mkdirSync(join(copy, "build"), { recursive: true });
  copyFileSync(built, join(copy, "build", "stop-point.js"));
  const manifest = { name: TESTKIT, version, type: "module", exports: { "./stop-point": "./build/stop-point.js" } };
  writeFileSync(join(copy, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return folder;
};

describe("the subject of the disk tier", () => {
  it("takes a folder with a writer and a check", () => {
    expect(diskSubjectProblems(SUBJECT)).toEqual([]);
    expect(diskSubjectProblems({ ...SUBJECT, env: { DISK_STEPS: "3" }, timeoutMs: 5_000 })).toEqual([]);
  });

  it("names each problem of a subject: no name, no folder, an empty argv and a time that is not positive", () => {
    expect(diskSubjectProblems({ ...SUBJECT, name: "", folder: join(FOLDER, "nope") })).toEqual([
      "the subject has no name",
      `the folder ${join(FOLDER, "nope")} of the subject is not a folder`,
    ]);
    expect(diskSubjectProblems({ ...SUBJECT, writer: [] as never, check: [""] as never, timeoutMs: 0 })).toEqual([
      "the writer is not an argv: a list of one or more texts",
      "the check is not an argv: a list of one or more texts",
      "the timeoutMs of the subject is a positive number of ms, not 0",
    ]);
  });

  it("takes a torn file that is a path in the disk, and names each other torn file", () => {
    expect(diskSubjectProblems({ ...SUBJECT, tornFile: "data/wal.log" })).toEqual([]);
    for (const tornFile of ["", "/var/disk/x", "../x", "a/../b", "a//b", "./a", "a::b", "a\nb", "a\\b"]) {
      expect(diskSubjectProblems({ ...SUBJECT, tornFile })).toEqual([
        `the tornFile of the subject is a path in the disk with no "..", no "::" and no line break, not ${JSON.stringify(tornFile)}`,
      ]);
    }
  });

  it("refuses a subject with problems before it builds an image", async () => {
    await expect(openDiskLab({ subject: { ...SUBJECT, name: "" }, code: { commit: COMMIT, dirty: false } })).rejects.toThrow(
      new RangeError("openDiskLab: the subject has no name"),
    );
  });
});

describe("the digest of a subject folder", () => {
  it("gives the same digest for the same paths and contents, and a new one for a change of a content or a path", () => {
    const one = folderDigest(folderWith({ "writer.mts": "a", "lib/check.mts": "b" }));
    expect(one).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(folderDigest(folderWith({ "lib/check.mts": "b", "writer.mts": "a" }))).toBe(one);
    expect(folderDigest(folderWith({ "writer.mts": "a", "lib/check.mts": "c" }))).not.toBe(one);
    expect(folderDigest(folderWith({ "writer.mts": "a", "lib/other.mts": "b" }))).not.toBe(one);
  });

  it("does not read the output of a local build or the packages of the folder", () => {
    const plain = folderDigest(folderWith({ "writer.mts": "a" }));
    expect(folderDigest(folderWith({ "writer.mts": "a", "node_modules/x/index.js": "x", "target/out": "y" }))).toBe(plain);
  });
});

describe("the packages of a subject folder", () => {
  const manifest = (version: string): string => JSON.stringify({ name: "x", version });

  it("gives the version and the content digest of each package, also of one with a scope", () => {
    const files = { "writer.mts": "a", "node_modules/x/package.json": manifest("1.2.3"), "node_modules/x/index.js": "x", "node_modules/@s/y/package.json": manifest("0.1.0"), "node_modules/.bin/x": "x" };
    const packages = folderPackages(folderWith(files));
    expect(Object.keys(packages)).toEqual(["@s/y", "x"]);
    expect(packages["x"]).toEqual({ version: "1.2.3", digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) as string });
    // the same version with another content is another package
    expect(folderPackages(folderWith({ ...files, "node_modules/x/index.js": "z" }))["x"]).not.toEqual(packages["x"]);
  });

  it("gives nothing for a folder with no packages, and refuses a package with no version", () => {
    expect(folderPackages(folderWith({ "writer.mts": "a" }))).toEqual({});
    expect(() => folderPackages(folderWith({ "node_modules/x/package.json": "{}" }))).toThrow("the package x of the subject folder has no version");
  });
});

describe("the writer of the self-test, with the stop point of rigor-testkit", () => {
  /** This function runs the writer in a folder of its own on this machine, with the order of a step. */
  const write = (step: number | undefined) => {
    const subject = subjectFolder();
    const disk = folderWith({});
    const progress = join(disk, "progress.ndjson");
    const order = stopOrderOf(step === undefined ? undefined : { at: { step }, signal: "SIGKILL" }, progress);
    const run = spawnSync(process.execPath, [join(subject, "writer.mts")], { cwd: disk, env: { ...process.env, DISK_STEPS: "4", [STOP_ENV]: JSON.stringify(order) }, encoding: "utf8" });
    return { subject, run, lines: parseProgress(readFileSync(progress, "utf8")), synced: readFileSync(join(disk, "synced.log"), "utf8") };
  };

  it("stops itself at the step of the order, with no code of the protocol in the writer", () => {
    const { run, lines, synced } = write(2);
    expect(run.signal).toBe("SIGKILL");
    expect(lines).toEqual([{ step: 0, label: "write 0" }, { step: 1, label: "write 1" }, { step: 2, label: "write 2", stop: true }]);
    expect(synced).toBe("line 0\nline 1\nline 2\n");
    expect(readFileSync(join(FOLDER, "writer.mts"), "utf8")).not.toMatch(/RIGOR_STOP|SIGKILL|process\.kill/);
  });

  it("writes each step with no stop, and the record names the version of the copied file", () => {
    const { subject, run, lines } = write(undefined);
    expect(run.status).toBe(0);
    expect(lines).toHaveLength(4);
    expect(folderPackages(subject)[TESTKIT]?.version).toMatch(/^\d+\.\d+\.\d+$/);
    // the copy of the package is not in the digest of the subject
    expect(folderDigest(subject)).toBe(folderDigest(FOLDER));
  });
});

describe("the pins of a disk record", () => {
  const record = { code: { commit: COMMIT, dirty: false }, image: { tag: TAG, build: BUILD } };

  it("takes a record with a commit, a clean checkout and an image with its build record", () => {
    expect(diskRecordProblems(record)).toEqual([]);
  });

  it("refuses a record with no commit, a checkout with changes, or an image with no build record", () => {
    expect(diskRecordProblems({ ...record, code: undefined })).toEqual(["the record has no commit of the code that operated"]);
    expect(diskRecordProblems({ ...record, code: { commit: COMMIT, dirty: true } })).toEqual([DIRTY]);
    expect(diskRecordProblems({ ...record, image: { tag: TAG } })).toEqual([`the image lazyfs: the image ${TAG} is a build with no build record`]);
    expect(diskRecordProblems({ ...record, image: { tag: TAG, build: { ...BUILD, tag: "loom-harness-lazyfs:ba9876543210" } } })).toEqual([
      `the image lazyfs: the build record has the tag loom-harness-lazyfs:ba9876543210, not the tag of the image ${TAG}`,
    ]);
  });
});

describe("a fault of the disk tier", () => {
  it("refuses a fault with problems before it starts a container", async () => {
    const lab: DiskLab = {
      subject: SUBJECT,
      digest: folderDigest(FOLDER),
      image: { tag: TAG, build: BUILD },
      code: { commit: COMMIT, dirty: false },
      substrate: {} as DiskLab["substrate"],
    };
    await expect(runDiskFault(lab, { kind: "lose-unsynced", at: { step: -1 } })).rejects.toThrow(RangeError);
    await expect(runDiskFault(lab, { kind: "torn" as never, at: { step: 1 } })).rejects.toThrow(RangeError);
  });

  it("applies each kind of rigor-chaos, and refuses a torn write of a subject with no torn file", async () => {
    const lab: DiskLab = {
      subject: SUBJECT,
      digest: folderDigest(FOLDER),
      image: { tag: TAG, build: BUILD },
      code: { commit: COMMIT, dirty: false },
      substrate: {} as DiskLab["substrate"],
    };
    expect(DISK_TIER_KINDS).toEqual(["lose-unsynced", "torn-write", "fsync-error", "full", "slow"]);
    const { tornFile: _, ...plain } = SUBJECT;
    await expect(runDiskFault({ ...lab, subject: plain }, { kind: "torn-write", at: { step: 1 }, keep: 0.5 })).rejects.toThrow(
      new RangeError("runDiskFault: a torn-write needs the tornFile of the subject."),
    );
  });

  // The rig map of rigor names each disk fault as `disk-<kind>` on the layer `disk`. The rig `systems.disk` of
  // `docs/rigs.json` thus names each kind of the tier, and a new kind changes the record in the same change.
  it("the rig systems.disk of docs/rigs.json names each kind of the tier, and nothing else", () => {
    const text = readFileSync(fileURLToPath(new URL("../../../docs/rigs.json", import.meta.url)), "utf8");
    const rigs = (JSON.parse(text) as { readonly rigs: readonly { readonly id: string; readonly cells: readonly Readonly<Record<string, readonly string[]>>[] }[] }).rigs;
    const cells = rigs.find((rig) => rig.id === "systems.disk")?.cells ?? [];
    const pairs = cells.flatMap((cell) => (cell["fault"] ?? []).flatMap((fault) => (cell["layer"] ?? []).map((layer) => `${fault}@${layer}`)));
    expect([...new Set(pairs)].sort()).toEqual(DISK_TIER_KINDS.map((kind) => `disk-${kind}@disk`).sort());
  });
});

describe("the scripts that the image starts with no build", () => {
  // The containers run these files on Node.js with no build or typecheck. A file that does not parse stops each container
  // at its start, and only the Docker cases of disk.yml see it. This check sees it in each run of the tests.
  const files = ["../image/lazyfs/start.mts", "disk-subject/writer.mts", "disk-subject/check.mts"];
  it.each(files)("%s parses on Node.js", (file) => {
    const path = fileURLToPath(new URL(file, import.meta.url));
    expect(() => execFileSync(process.execPath, ["--check", path], { stdio: "pipe" })).not.toThrow();
  });
});

describe("the command of the fault layer", () => {
  it("fails the next fsync, fills the disk or slows each write and fsync, and has no command for a kind of LazyFS", () => {
    expect(diskLayerCommand({ kind: "fsync-error", at: { step: 1 } })).toBe("fsync-error");
    expect(diskLayerCommand({ kind: "fsync-error", at: { step: 1 }, keepDirty: false })).toBe("fsync-error");
    expect(diskLayerCommand({ kind: "fsync-error", at: { step: 1 }, keepDirty: true })).toBe("fsync-error keep-dirty");
    expect(diskLayerCommand({ kind: "full", at: { ms: 10 } })).toBe("full");
    expect(diskLayerCommand({ kind: "slow", at: { step: 1 }, ms: 250 })).toBe("slow 250");
    expect(diskLayerCommand({ kind: "lose-unsynced", at: { step: 1 } })).toBeUndefined();
    expect(diskLayerCommand({ kind: "torn-write", at: { step: 1 }, keep: 0.5 })).toBeUndefined();
  });
});

describe("the command of a torn write", () => {
  it("tears the next write into eighths and keeps the first parts, or crashes LazyFS before a write that keeps none", () => {
    expect(diskTornCommand("synced.log", 3 / 8)).toBe("lazyfs::torn-op::file=/var/disk/synced.log::parts=8::persist=1,2,3::occurrence=1");
    expect(diskTornCommand("data/wal.log", 0.99)).toBe("lazyfs::torn-op::file=/var/disk/data/wal.log::parts=8::persist=1,2,3,4,5,6,7::occurrence=1");
    expect(diskTornCommand("synced.log", 0.2)).toBe("lazyfs::torn-op::file=/var/disk/synced.log::parts=8::persist=1::occurrence=1");
    expect(diskTornCommand("synced.log", 0)).toBe(String.raw`lazyfs::crash::timing=before::op=write::from_rgx=^/var/disk/synced\.log$`);
    expect(diskTornCommand("synced.log", 0.1)).toBe(diskTornCommand("synced.log", 0));
  });

  it("refuses a file that is not a path in the disk, and a part that is not from 0 to less than 1", () => {
    expect(() => diskTornCommand("../x", 0.5)).toThrow(RangeError);
    expect(() => diskTornCommand("a::b", 0.5)).toThrow(RangeError);
    for (const keep of [1, -0.1, Number.NaN]) expect(() => diskTornCommand("x", keep)).toThrow(RangeError);
  });
});

/** One case of the self-test: a fault, the environment of the writer, and the result that the gate expects. */
interface SelfTest {
  readonly name: string;
  readonly fault: DiskFault;
  readonly env?: Readonly<Record<string, string>>;
  readonly writer: { readonly exit: number; readonly stopped: boolean; readonly steps?: number; readonly lastStep?: number };
  /** The count of the lines that the disk kept of `synced.log`. A fault at a time gives the count of the stop points, or one more. */
  readonly synced: number | "steps";
  /** The count of the lines that the disk kept of `unsynced.log`. The writer made none of them durable. */
  readonly unsynced: number;
  /**
   * The size of `synced.log` after its whole lines. `whole` is no more bytes. `torn` is a part of the next line: more than
   * none and less than all of it. Each line before the tear is `line <n>` with the padding of `DISK_PAD`.
   */
  readonly bytes?: "whole" | "torn";
  /** For a torn write, this value is `true` when LazyFS must end after the arm: the write tore. */
  readonly crashed?: boolean;
  /** The index of the last whole line of `synced.log`. More than `synced` less one is a lost line before later lines. */
  readonly syncedLast?: number;
  /** For a fault of the fault layer, the count of the operations that the fault changed. */
  readonly hits?: number;
  /** The least time in ms of the writer: a slow disk adds its time to each write and fsync after the point. */
  readonly minMs?: number;
}

/** The self-test as data. The writer writes 8 steps by default, and the check counts the lines that the disk kept. */
const SELF_TEST: readonly SelfTest[] = [
  {
    name: "a power cut at the step 3 keeps the 4 synced lines, and none of the lines with no fsync",
    fault: { kind: "lose-unsynced", at: { step: 3 } },
    writer: { exit: 137, stopped: true, steps: 4, lastStep: 3 },
    synced: 4,
    unsynced: 0,
  },
  {
    name: "a power cut after the end of the writer: its close made no line durable",
    fault: { kind: "lose-unsynced", at: { step: 50 } },
    writer: { exit: 0, stopped: false, steps: 8, lastStep: 7 },
    synced: 8,
    unsynced: 0,
  },
  {
    name: "a power cut at 1500 ms keeps each synced line up to the stop",
    fault: { kind: "lose-unsynced", at: { ms: 1500 } },
    env: { DISK_STEPS: "1000", DISK_PAUSE_MS: "20" },
    writer: { exit: 137, stopped: true },
    synced: "steps",
    unsynced: 0,
  },
  {
    name: "a torn write after the step 3 keeps the 4 synced lines and 3 eighths of the next line, and none with no fsync",
    fault: { kind: "torn-write", at: { step: 3 }, keep: 3 / 8 },
    env: { DISK_PAD: "120" },
    writer: { exit: 1, stopped: true, steps: 4, lastStep: 3 },
    synced: 4,
    unsynced: 0,
    bytes: "torn",
    crashed: true,
  },
  {
    name: "a torn write that keeps no part: LazyFS ends before the write, and the disk keeps only the 4 synced lines",
    fault: { kind: "torn-write", at: { step: 3 }, keep: 0 },
    env: { DISK_PAD: "120" },
    writer: { exit: 1, stopped: true, steps: 4, lastStep: 3 },
    synced: 4,
    unsynced: 0,
    bytes: "whole",
    crashed: true,
  },
  {
    name: "a failed fsync after the step 3 stops the writer, and the disk keeps the 4 synced lines",
    fault: { kind: "fsync-error", at: { step: 3 } },
    writer: { exit: 1, stopped: true, steps: 4, lastStep: 3 },
    synced: 4,
    unsynced: 0,
    syncedLast: 3,
    hits: 1,
  },
  {
    name: "a retry of a failed fsync passes, but the disk lost the line of the failed fsync and kept the later lines",
    fault: { kind: "fsync-error", at: { step: 3 } },
    env: { DISK_RETRY: "1" },
    writer: { exit: 0, stopped: true, steps: 8, lastStep: 7 },
    synced: 4,
    unsynced: 0,
    syncedLast: 7,
    hits: 1,
  },
  {
    name: "a failed fsync that keeps the writes: the retry makes the line durable, and the disk keeps the 8 synced lines",
    fault: { kind: "fsync-error", at: { step: 3 }, keepDirty: true },
    env: { DISK_RETRY: "1" },
    writer: { exit: 0, stopped: true, steps: 8, lastStep: 7 },
    synced: 8,
    unsynced: 0,
    syncedLast: 7,
    hits: 1,
  },
  {
    name: "a full disk after the step 3 fails the next write, and the disk keeps the 4 synced lines",
    fault: { kind: "full", at: { step: 3 } },
    writer: { exit: 1, stopped: true, steps: 4, lastStep: 3 },
    synced: 4,
    unsynced: 0,
    syncedLast: 3,
    hits: 1,
  },
  {
    name: "a slow disk after the step 3 slows the 12 later writes and fsyncs, and the disk keeps the 8 synced lines",
    fault: { kind: "slow", at: { step: 3 }, ms: 100 },
    writer: { exit: 0, stopped: true, steps: 8, lastStep: 7 },
    synced: 8,
    unsynced: 0,
    syncedLast: 7,
    hits: 12,
    minMs: 1200,
  },
];

/** This function gives each difference between the record of a case and the result that the case expects. */
const selfTestProblems = (record: DiskRecord, expected: SelfTest): string[] => {
  const persisted = record.persisted as {
    readonly synced: number | null;
    readonly unsynced: number | null;
    readonly syncedBytes: number | null;
    readonly syncedLast: number | null;
  };
  const { writer } = record;
  const problems: string[] = [];
  if (writer.exit !== expected.writer.exit) problems.push(`the writer ended with ${writer.exit}, not ${expected.writer.exit}`);
  if (writer.stopped !== expected.writer.stopped) problems.push(`the writer stopped: ${writer.stopped}, not ${expected.writer.stopped}`);
  if (expected.writer.steps !== undefined && writer.steps !== expected.writer.steps) problems.push(`the writer got to ${writer.steps} stop points, not ${expected.writer.steps}`);
  if (expected.writer.lastStep !== undefined && writer.lastStep !== expected.writer.lastStep) problems.push(`the last step is ${writer.lastStep}, not ${expected.writer.lastStep}`);
  const synced = persisted.synced;
  const syncedOk = expected.synced === "steps" ? synced !== null && synced >= writer.steps && synced <= writer.steps + 1 && writer.steps > 0 : synced === expected.synced;
  if (!syncedOk) problems.push(`the disk kept ${synced} synced lines, not ${expected.synced === "steps" ? `${writer.steps} or ${writer.steps + 1}` : expected.synced}`);
  if (persisted.unsynced !== expected.unsynced) problems.push(`the disk kept ${persisted.unsynced} lines with no fsync, not ${expected.unsynced}`);
  if (expected.bytes !== undefined && typeof expected.synced === "number") {
    // A line with an index of one digit is "line 4", a space, the padding and a line break.
    const line = 8 + Number(expected.env?.["DISK_PAD"] ?? "0");
    const whole = expected.synced * line;
    const bytes = persisted.syncedBytes;
    const bytesOk = expected.bytes === "whole" ? bytes === whole : bytes !== null && bytes > whole && bytes < whole + line;
    if (!bytesOk) problems.push(`synced.log has ${bytes} bytes, not ${expected.bytes === "whole" ? whole : `more than ${whole} and less than ${whole + line}`}`);
  }
  if (expected.crashed !== undefined && record.torn?.crashed !== expected.crashed) {
    problems.push(`LazyFS ended after the arm: ${String(record.torn?.crashed)}, not ${expected.crashed}`);
  }
  if (expected.syncedLast !== undefined && persisted.syncedLast !== expected.syncedLast) {
    problems.push(`the last whole line of synced.log is ${persisted.syncedLast}, not ${expected.syncedLast}`);
  }
  if (expected.hits !== undefined) {
    if (record.layer?.armed !== true) problems.push("the tier did not arm the fault layer");
    if (record.layer?.hits !== expected.hits) problems.push(`the fault changed ${String(record.layer?.hits)} operations, not ${expected.hits}: ${JSON.stringify(record.layer?.first)}`);
  }
  if (expected.minMs !== undefined && !(writer.ms >= expected.minMs)) problems.push(`the writer took ${Math.round(writer.ms)} ms, not ${expected.minMs} ms or more`);
  return problems;
};

const git = (args: readonly string[]): string => execFileSync("git", [...args], { cwd: FOLDER, encoding: "utf8" }).trim();

describe.skipIf(!RUN)("the disk tier on Docker (HARNESS_DISK=1)", () => {
  const labs = new Map<string, DiskLab>();
  beforeAll(async () => {
    const folder = subjectFolder();
    const code = { commit: git(["rev-parse", "HEAD"]), dirty: git(["status", "--porcelain", "--untracked-files=no"]) !== "" };
    for (const each of SELF_TEST) {
      const key = JSON.stringify(each.env ?? {});
      if (!labs.has(key)) labs.set(key, await openDiskLab({ subject: { ...SUBJECT, folder, ...(each.env === undefined ? {} : { env: each.env }) }, code }));
    }
    if (OUT !== undefined) mkdirSync(OUT, { recursive: true });
  }, 900_000);

  for (const [index, each] of SELF_TEST.entries()) {
    it(each.name, async () => {
      const record = await runDiskFault(labs.get(JSON.stringify(each.env ?? {}))!, each.fault);
      if (OUT !== undefined) writeFileSync(join(OUT, `case-${index}.json`), `${JSON.stringify(record, null, 2)}\n`);
      expect(record.format).toBe(DISK_RECORD_FORMAT);
      expect(record.image.id).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(diskRecordProblems(record)).toEqual([]);
      expect(Object.keys(record.subject.packages ?? {})).toEqual([TESTKIT]);
      expect(selfTestProblems(record, each)).toEqual([]);
    }, 180_000);
  }
});
