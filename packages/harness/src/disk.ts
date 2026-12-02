import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { checkDiskFault, stopTriggerOf, type DiskFault, type DiskFaultKind } from "@mark1russell7/rigor-chaos";
import { STOP_ENV, parseProgress, stopOrderOf } from "@mark1russell7/rigor-testkit/stop";
import { escapeRegExp } from "@mark1russell7/text";
import { buildRecordOf, imageOf, shippedSource, sources, type BuildRecord } from "./image.ts";
import { STOP, containers } from "./lab.ts";
import { DIRTY, commitProblems, imagePinProblems, type RecordCode } from "./pins.ts";
import { substrateHere, type Substrate } from "./substrate.ts";

/**
 * The disk tier applies a disk plan of `@mark1russell7/rigor-chaos` to the files of a program. Each fault starts one new
 * container of the shipped image `lazyfs`. LazyFS is a FUSE file system that keeps each write in its cache until an
 * fsync.
 *
 * The writer of the subject writes its files on the mount of LazyFS, and the fault stops it at its point. Then
 * `lazyfs::clear-cache` loses each write of data after the last fsync: the state of the disk after a power cut. LazyFS
 * applies each new file, each rename and each unlink at once, so the cut keeps each directory entry. This is the rule
 * of the kind `lose-unsynced`. The check of the subject reads the files that the disk kept, and writes one JSON value. The record
 * keeps that value.
 *
 * A point at a step uses the stop points of `@mark1russell7/rigor-testkit/stop` in the writer: the writer stops itself
 * at the step with `SIGKILL`. A point at a time stops the writer with `SIGKILL` after that time from its start.
 *
 * A fault of the kind `torn-write` arms LazyFS at its point. At a step, the writer pauses itself with `SIGSTOP`. The tier
 * sends the command `lazyfs::torn-op` for the file `tornFile` of the subject, waits for the answer of LazyFS, and then
 * continues the writer. The next write to the file keeps only its first parts on the disk, and LazyFS ends: a power cut
 * in that write. The tier refuses `fsync-error`, `full` and `slow`: LazyFS cannot apply them.
 *
 * The container is privileged: it needs `/dev/fuse` and a mount. The AppArmor profile of Docker refuses a FUSE mount in
 * a container that is not privileged. Thus the tier operates only in CI, in the workflow `disk.yml`.
 */

/** The folder of the subject in the container. */
export const DISK_SUBJECT = "/opt/subject";
/** The mount of LazyFS in the container. The writer operates in this folder. */
export const DISK_MOUNT = "/mnt/disk";
/** The folder that holds the files under the mount. The check operates in this folder after the fault. */
export const DISK_ROOT = "/var/disk";
/** The format of a record of the disk tier. */
export const DISK_RECORD_FORMAT = "harness-disk/1";

const FAULTS = "/run/lazyfs/faults.fifo";
const DONE = "/run/lazyfs/done.fifo";
const PROGRESS = "/tmp/rigor-progress.jsonl";
/** The image keeps the container after LazyFS ends when this file exists. The tier makes it before it arms a crash. */
const ARMED = "/run/lazyfs/armed";
/** The image writes the exit of LazyFS to this file after an armed crash. */
const EXIT = "/run/lazyfs/exit";
/** The image writes one line for each answer of LazyFS to a fault command: `ok` or `error`, then the line of its log. */
const ACKS = "/run/lazyfs/acks";
/** A torn write divides the write at the point into this number of parts. The `keep` of the fault tells the parts that stay. */
const TORN_PARTS = 8;
/** The time in ms between two reads of the progress file or of the answers of LazyFS. */
const POLL_MS = 50;
/** The time in ms for the exit of LazyFS after the end of the writer of a torn write. */
const EXIT_MS = 5_000;
/** The default time in ms for the writer of a fault at a step. */
const WRITER_MS = 60_000;
/** The time in s for the clear of the cache. */
const CLEAR_S = 30;
/** The output of the writer in a record holds this number of the last characters. */
const OUTPUT_LIMIT = 4_000;

/** The kinds of `@mark1russell7/rigor-chaos` that the disk tier applies. The tier refuses a fault of each other kind. */
export const DISK_TIER_KINDS: readonly DiskFaultKind[] = ["lose-unsynced", "torn-write"];

/** The subject of the disk tier: a folder with a writer and a check. */
export interface DiskSubject {
  /** The name of the subject, for the record. */
  readonly name: string;
  /** The folder of the subject on this machine. The tier copies it to `DISK_SUBJECT` in each container. */
  readonly folder: string;
  /** The argv of the writer, with no shell. It operates in `DISK_MOUNT`. An example is `["node", "/opt/subject/writer.mjs"]`. */
  readonly writer: readonly [string, ...string[]];
  /** The argv of the check, with no shell. It operates in `DISK_ROOT` after the fault, and writes one JSON value. */
  readonly check: readonly [string, ...string[]];
  /** The variables of the environment of the writer and of the check. */
  readonly env?: Readonly<Record<string, string>>;
  /** The time in ms for the writer of a fault at a step. The default is 60 000. After it, the writer gets `SIGKILL`. */
  readonly timeoutMs?: number;
  /**
   * The file that a `torn-write` tears, as a path in `DISK_ROOT`. The tier tears the first write to it after the point
   * of the fault. A subject with no `tornFile` gets no `torn-write`.
   */
  readonly tornFile?: string;
}

/** The options of `openDiskLab`. */
export interface DiskLabOptions {
  readonly subject: DiskSubject;
  /** The commit of the code that operates, and if its tracked files have changes. The record keeps it. */
  readonly code: RecordCode;
}

/** The image of the disk tier: its tag, and the record of its build. */
export interface DiskImage {
  readonly tag: string;
  readonly build?: BuildRecord;
}

/** A disk lab holds the parts that stay the same from one fault of a plan to the next. */
export interface DiskLab {
  readonly subject: DiskSubject;
  /** The sha256 of the path and the content of each file of the subject folder. */
  readonly digest: string;
  readonly image: DiskImage;
  readonly code: RecordCode;
  readonly substrate: Substrate;
}

/** The record of the writer of one fault. */
export interface DiskWriterRecord {
  /** The exit code of the writer. A stop with `SIGKILL` gives 137. */
  readonly exit: number;
  /** This value is `true` when the fault stopped the writer at its point. A writer that ends first gives `false`. */
  readonly stopped: boolean;
  /** The number of the stop points that the writer got to. */
  readonly steps: number;
  /** The last stop point that the writer got to, or `null` when it got to no point. */
  readonly lastStep: number | null;
  readonly lastLabel: string | null;
  /** The time in ms from the start of the writer to its end. */
  readonly ms: number;
  /** The last characters of the output of the writer. */
  readonly output: string;
}

/** The record of the arm of LazyFS for a `torn-write`. */
export interface DiskTornRecord {
  /** The fault command that the tier sent to LazyFS. */
  readonly command: string;
  /** This value is `true` when the tier sent the command. A writer that ends before the point gives `false`. */
  readonly armed: boolean;
  /**
   * This value is `true` when LazyFS ended after the arm: the write tore. When the writer wrote no more to the file, the
   * value is `false`, and the tier cuts the power with `lazyfs::clear-cache` as for `lose-unsynced`.
   */
  readonly crashed: boolean;
  /** The exit of LazyFS, as `code=<n>` or `signal=<name>`. The value is `null` when LazyFS did not end. */
  readonly exit: string | null;
}

/** The record of one fault of a disk plan. */
export interface DiskRecord {
  readonly format: typeof DISK_RECORD_FORMAT;
  readonly fault: DiskFault;
  readonly subject: { readonly name: string; readonly digest: string };
  /** The image: its tag, the id of the image of the container, and the record of its build. */
  readonly image: DiskImage & { readonly id: string };
  readonly code: RecordCode;
  readonly substrate: Substrate;
  readonly writer: DiskWriterRecord;
  /** The arm of LazyFS. Only a `torn-write` has it. */
  readonly torn?: DiskTornRecord;
  /** The JSON value that the check wrote: what the disk kept. */
  readonly persisted: unknown;
  /** The time when `runDiskFault` started the fault, in ISO 8601. */
  readonly at: string;
}

const isArgv = (value: unknown): boolean =>
  Array.isArray(value) && value.length > 0 && value.every((part) => typeof part === "string" && part.length > 0);

/** This function gives each problem of a subject of the disk tier. An empty list means that the subject is correct. */
export const diskSubjectProblems = (subject: DiskSubject): string[] => {
  const problems: string[] = [];
  if (typeof subject.name !== "string" || subject.name.length === 0) problems.push("the subject has no name");
  if (typeof subject.folder !== "string" || subject.folder.length === 0) problems.push("the subject has no folder");
  else if (!statSync(subject.folder, { throwIfNoEntry: false })?.isDirectory()) problems.push(`the folder ${subject.folder} of the subject is not a folder`);
  if (!isArgv(subject.writer)) problems.push("the writer is not an argv: a list of one or more texts");
  if (!isArgv(subject.check)) problems.push("the check is not an argv: a list of one or more texts");
  const timeoutMs = subject.timeoutMs;
  if (timeoutMs !== undefined && !(Number.isFinite(timeoutMs) && timeoutMs > 0)) problems.push(`the timeoutMs of the subject is a positive number of ms, not ${String(timeoutMs)}`);
  const torn = subject.tornFile;
  if (torn !== undefined && !isTornFile(torn)) {
    problems.push(`the tornFile of the subject is a path in the disk with no "..", no "::" and no line break, not ${JSON.stringify(torn)}`);
  }
  return problems;
};

const isTornFile = (file: unknown): boolean =>
  typeof file === "string" &&
  file.length > 0 &&
  !isAbsolute(file) &&
  !file.startsWith("/") &&
  !file.includes("::") &&
  !/[\n\r\0\\]/.test(file) &&
  file.split("/").every((part) => part !== "" && part !== "." && part !== "..");

/**
 * This function gives the fault command of LazyFS for a `torn-write` of a file of the disk. A part `keep` from 1/8 tears
 * the next write into 8 parts, and the disk keeps the first `floor(keep × 8)` parts. A smaller part crashes LazyFS before
 * the write, thus the disk keeps none of it. It throws a `RangeError` for a file that is not a path in the disk.
 */
export const diskTornCommand = (file: string, keep: number): string => {
  if (!isTornFile(file)) throw new RangeError(`diskTornCommand: the file is a path in the disk with no "..", no "::" and no line break, not ${JSON.stringify(file)}.`);
  if (!(keep >= 0 && keep < 1)) throw new RangeError(`diskTornCommand: the part keep is a number from 0 to less than 1, not ${String(keep)}.`);
  const path = `${DISK_ROOT}/${file}`;
  const parts = Math.floor(keep * TORN_PARTS);
  if (parts === 0) return `lazyfs::crash::timing=before::op=write::from_rgx=^${escapeRegExp(path)}$`;
  const persist = Array.from({ length: parts }, (_, index) => index + 1).join(",");
  return `lazyfs::torn-op::file=${path}::parts=${TORN_PARTS}::persist=${persist}::occurrence=1`;
};

/** This function gives the sha256 of the path and the content of each file under a folder, in a stable sequence. */
export const folderDigest = (folder: string): string => {
  const root = resolve(folder);
  const hash = createHash("sha256");
  for (const file of sources(root)) {
    hash.update(`${relative(root, file).replaceAll("\\", "/")}\n`);
    hash.update(createHash("sha256").update(readFileSync(file)).digest("hex"));
    hash.update("\n");
  }
  return `sha256:${hash.digest("hex")}`;
};

/**
 * This function builds the image `lazyfs` once, and gives the lab of a subject. It throws a `RangeError` for a subject
 * with problems. The lab reads the substrate of this machine: a container lab is the layer E1.
 */
export const openDiskLab = async (options: DiskLabOptions): Promise<DiskLab> => {
  const problems = diskSubjectProblems(options.subject);
  if (problems.length > 0) throw new RangeError(`openDiskLab: ${problems.join("; ")}`);
  const source = shippedSource("lazyfs");
  const tag = await imageOf(source);
  const build = buildRecordOf(source);
  return {
    subject: options.subject,
    digest: folderDigest(options.subject.folder),
    image: { tag, ...(build === undefined ? {} : { build }) },
    code: options.code,
    substrate: substrateHere("E1"),
  };
};

const tail = (text: string): string => text.slice(-OUTPUT_LIMIT);

/**
 * This function applies one fault of a disk plan in one new container, and gives its record. It throws a `RangeError`
 * for a fault with problems. The promise rejects when LazyFS does not clear its cache, or when the check does not end
 * with the code 0 and one JSON value. Thus a check that cannot read the disk gives no record. The time limit of the
 * cut also covers the write of the command to LazyFS: that write waits when LazyFS did not start.
 *
 * It also throws a `RangeError` for a kind that is not in `DISK_TIER_KINDS`, and for a `torn-write` of a subject with
 * no `tornFile`. The promise rejects when LazyFS refuses the command of a torn write, or does not answer it.
 */
export const runDiskFault = async (lab: DiskLab, fault: DiskFault): Promise<DiskRecord> => {
  const problems = checkDiskFault(fault);
  if (problems.length > 0) throw new RangeError(`runDiskFault: ${problems.join(" ")}`);
  if (!DISK_TIER_KINDS.includes(fault.kind)) {
    throw new RangeError(`runDiskFault: the disk tier does not apply the kind ${fault.kind}. It applies ${DISK_TIER_KINDS.join(" and ")}.`);
  }
  const tornFile = lab.subject.tornFile;
  if (fault.kind === "torn-write" && tornFile === undefined) throw new RangeError("runDiskFault: a torn-write needs the tornFile of the subject.");
  const command = fault.kind === "torn-write" ? diskTornCommand(tornFile!, fault.keep) : undefined;
  const trigger = stopTriggerOf(fault.at);
  if (trigger === undefined) throw new RangeError(`runDiskFault: the point of the fault is not a step or a time.`);
  const at = new Date().toISOString();

  const { GenericContainer, Wait, getContainerRuntimeClient } = await containers();
  const container = await new GenericContainer(lab.image.tag)
    .withPrivilegedMode()
    .withCopyDirectoriesToContainer([{ source: resolve(lab.subject.folder), target: DISK_SUBJECT }])
    .withWaitStrategy(Wait.forSuccessfulCommand(`mountpoint -q ${DISK_MOUNT}`).withStartupTimeout(60_000))
    .start();
  try {
    const runtime = await getContainerRuntimeClient();
    const id = (await runtime.container.inspect(runtime.container.getById(container.getId()))).Image;
    const env = lab.subject.env ?? {};

    // A step goes into the order, and the writer stops itself. A time is the limit of `timeout`, which sends SIGKILL.
    // A torn write at a step pauses the writer with SIGSTOP. A torn write at a time does not stop the writer: the tier arms
    // LazyFS at the time, and the writer runs on.
    const order =
      command !== undefined && trigger.measure === "step"
        ? { progress: PROGRESS, step: trigger.value, signal: "SIGSTOP" }
        : stopOrderOf({ at: fault.at, signal: "SIGKILL" }, PROGRESS);
    const limitMs = trigger.measure === "ms" && command === undefined ? trigger.value : (lab.subject.timeoutMs ?? WRITER_MS);
    if (command !== undefined) await container.exec(["touch", ARMED]);
    const started = performance.now();
    let ended = false;
    const writing = container
      .exec(["timeout", "-s", "KILL", String(limitMs / 1_000), ...lab.subject.writer], {
        workingDir: DISK_MOUNT,
        env: { ...env, [STOP_ENV]: JSON.stringify(order) },
      })
      .finally(() => {
        ended = true;
      });
    // A failed arm stops the container in `finally`. Then the exec of the writer rejects, and nothing reads it.
    writing.catch(() => undefined);
    const armed = command === undefined ? false : await armLazyFs(container, trigger, command, () => ended);
    const write = await writing;
    const ms = performance.now() - started;

    let torn: DiskTornRecord | undefined;
    if (command !== undefined) {
      const exit = armed ? await lazyFsExit(container) : null;
      torn = { command, armed, crashed: exit !== null, exit };
    }

    // The power cut: LazyFS loses each write after the last fsync, then writes its answer to the second FIFO. The limit
    // covers the write to the first FIFO too: that write waits forever when LazyFS did not open the FIFO. After a torn
    // write, LazyFS ended, and the disk already holds only what it kept.
    if (torn?.crashed !== true) {
      const cut = await container.exec(["timeout", String(CLEAR_S), "sh", "-c", `printf 'lazyfs::clear-cache\\n' > ${FAULTS} && head -n 1 ${DONE}`]);
      if (cut.exitCode !== 0 || cut.stdout.trim() !== "finished::clear-cache") {
        const limit = cut.exitCode === 124 ? `, the limit of ${CLEAR_S} s` : "";
        throw new Error(`runDiskFault: LazyFS did not clear its cache (exit ${cut.exitCode}${limit}): ${tail(cut.output.trim())}`);
      }
    }

    const progress = await container.exec(["cat", PROGRESS]);
    const lines = parseProgress(progress.exitCode === 0 ? progress.stdout : "");
    const last = lines.at(-1);

    const check = await container.exec([...lab.subject.check], { workingDir: DISK_ROOT, env: { ...env } });
    if (check.exitCode !== 0) throw new Error(`runDiskFault: the check ended with the code ${check.exitCode}: ${tail(check.output.trim())}`);
    let persisted: unknown;
    try {
      persisted = JSON.parse(check.stdout);
    } catch (error) {
      throw new Error(`runDiskFault: the output of the check is not one JSON value: ${tail(check.stdout.trim())}`, { cause: error });
    }

    // `timeout` gives 137 when it sends SIGKILL, and the code of the writer when the writer ends first. A torn write at a
    // time stops the writer when LazyFS ends.
    const stopped =
      trigger.measure === "step" ? lines.some((line) => line.stop === true) : torn === undefined ? write.exitCode === 137 : torn.crashed;
    return {
      format: DISK_RECORD_FORMAT,
      fault,
      subject: { name: lab.subject.name, digest: lab.digest },
      image: { ...lab.image, id },
      code: lab.code,
      substrate: lab.substrate,
      writer: {
        exit: write.exitCode,
        stopped,
        steps: lines.length,
        lastStep: last?.step ?? null,
        lastLabel: last?.label ?? null,
        ms,
        output: tail(write.output),
      },
      ...(torn === undefined ? {} : { torn }),
      persisted,
      at,
    };
  } finally {
    await container.stop(STOP);
  }
};

/** The point of a fault as a measure and a value. */
type Trigger = NonNullable<ReturnType<typeof stopTriggerOf>>;

/** The parts of a container of Testcontainers that the arm of LazyFS uses. */
interface Exec {
  exec(command: string[]): Promise<{ readonly exitCode: number; readonly stdout: string; readonly output: string }>;
}

/**
 * This function arms LazyFS at the point of a fault, and gives `true` when it sent the command. It gives `false` when the
 * writer ended before the point. At a step, it waits for the pause of the writer, and continues the writer after the
 * answer of LazyFS. It throws when LazyFS refuses the command or does not answer it in time.
 */
const armLazyFs = async (container: Exec, trigger: Trigger, command: string, ended: () => boolean): Promise<boolean> => {
  if (trigger.measure === "ms") {
    await sleep(trigger.value);
    if (ended()) return false;
  } else {
    for (;;) {
      const progress = await container.exec(["cat", PROGRESS]);
      if (parseProgress(progress.exitCode === 0 ? progress.stdout : "").some((line) => line.stop === true)) break;
      if (ended()) return false;
      await sleep(POLL_MS);
    }
  }
  // LazyFS reads one command in each read of the FIFO, thus each command has its own write.
  const sent = await container.exec(["timeout", String(CLEAR_S), "sh", "-c", `printf '%s\\n' "$1" > ${FAULTS}`, "sh", command]);
  if (sent.exitCode !== 0) throw new Error(`runDiskFault: the command did not go to LazyFS (exit ${sent.exitCode}): ${tail(sent.output.trim())}`);
  const deadline = performance.now() + CLEAR_S * 1_000;
  for (;;) {
    const acks = await container.exec(["cat", ACKS]);
    const answer = acks.exitCode === 0 ? acks.stdout.split("\n").find((line) => line.length > 0) : undefined;
    if (answer?.startsWith("ok ") === true) break;
    if (answer !== undefined) throw new Error(`runDiskFault: LazyFS refused the command ${command}: ${answer}`);
    if (performance.now() > deadline) throw new Error(`runDiskFault: LazyFS did not answer the command ${command} in ${CLEAR_S} s.`);
    await sleep(POLL_MS);
  }
  // A shell sends SIGCONT to each process that it can signal. The signal does not change a process that runs.
  if (trigger.measure === "step") await container.exec(["sh", "-c", "kill -CONT -1"]);
  return true;
};

/** This function gives the exit of LazyFS after an armed crash, or `null` when LazyFS did not end in `EXIT_MS`. */
const lazyFsExit = async (container: Exec): Promise<string | null> => {
  const deadline = performance.now() + EXIT_MS;
  for (;;) {
    const exit = await container.exec(["cat", EXIT]);
    if (exit.exitCode === 0 && exit.stdout.trim() !== "") return exit.stdout.trim();
    if (performance.now() > deadline) return null;
    await sleep(POLL_MS);
  }
};

/** These are the parts of a disk record that tell if it pins its code and its image. */
export interface DiskPinnable {
  readonly code?: RecordCode | undefined;
  readonly image: DiskImage;
}

/**
 * This function gives each problem of the pins of a disk record. The pins are the commit of the code and the image with
 * its build record. A checkout with changes is also a problem. A record with a problem is not a record.
 */
export const diskRecordProblems = (record: DiskPinnable): string[] => [
  ...new Set([
    ...commitProblems(record.code?.commit),
    ...(record.code?.dirty === true ? [DIRTY] : []),
    ...imagePinProblems("the image lazyfs", record.image.tag, record.image.build),
  ]),
];
