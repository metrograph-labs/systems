/**
 * The command of the image `lazyfs`. It starts LazyFS in the foreground: `/mnt/lazy` is its mount, and `/var/disk`
 * holds the files. After the mount of LazyFS, it starts the fault layer `faultfs` with `/mnt/disk` as its mount, above
 * `/mnt/lazy`. The subject writes in `/mnt/disk`. Node.js 24 of the image strips the types of this file.
 *
 * LazyFS opens `done.fifo` to write, and that open waits for a reader. LazyFS gets a reader of `done.fifo` as its
 * descriptor 3, and this process keeps the reader open. Thus LazyFS starts at once, and a write after a reader went away
 * does not stop it.
 *
 * LazyFS answers only `lazyfs::clear-cache` on `done.fifo`. Thus this process reads the log of LazyFS, and writes one line
 * to `acks` for each answer to a fault command: `ok` when LazyFS took the fault, `error` when it refused the fault.
 *
 * This process is PID 1 of the container. It gives `SIGTERM` and `SIGINT` to LazyFS, and it ends with the exit of LazyFS.
 * When the file `armed` exists, the end of LazyFS is a fault: this process writes the exit of LazyFS to `exit`, and keeps
 * the container for the check until a signal. A crash of LazyFS does not stop `faultfs`: each operation of the subject
 * then gives an error.
 */
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, constants, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { constants as os } from "node:os";
import type { Readable } from "node:stream";

const FAULTS = "/run/lazyfs/faults.fifo";
const DONE = "/run/lazyfs/done.fifo";
const ARMED = "/run/lazyfs/armed";
const EXIT = "/run/lazyfs/exit";
const ACKS = "/run/lazyfs/acks";
const COMMANDS = "/run/faultfs/commands.fifo";
/**
 * This function writes a line to the log of the container: stderr of PID 1. The image has no packages, so the script
 * imports no logger.
 */
const logLine = (line: string): void => {
  process.stderr.write(`${line}
`);
};
/** The time in ms between two reads of the mounts while LazyFS starts. */
const MOUNT_POLL_MS = 50;

execFileSync("mkfifo", [FAULTS, DONE, COMMANDS], { stdio: "inherit" });
// On Linux, an open of a FIFO to read and write does not wait for the other end, the same as `exec 3<>` of a shell
const reader = openSync(DONE, constants.O_RDWR);
const lazyfs = spawn(
  "/usr/local/bin/lazyfs",
  ["/mnt/lazy", "--config-path", "/etc/lazyfs/config.toml", "-o", "allow_other", "-o", "modules=subdir", "-o", "subdir=/var/disk", "-f"],
  { stdio: ["inherit", "pipe", "pipe", reader] },
);

/** This function copies a stream of the log of LazyFS to the log of the container, and writes each answer to `acks`. */
const watch = (from: Readable, to: NodeJS.WriteStream): void => {
  let rest = "";
  from.on("data", (chunk: Buffer) => {
    to.write(chunk);
    const lines = (rest + chunk.toString("utf8")).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      if (line.includes("configured successfully") || line.includes("received: VALID crash fault")) appendFileSync(ACKS, `ok ${line}\n`);
      else if (line.includes("received: INVALID")) appendFileSync(ACKS, `error ${line}\n`);
    }
  });
};
if (lazyfs.stdout !== null) watch(lazyfs.stdout, process.stdout);
if (lazyfs.stderr !== null) watch(lazyfs.stderr, process.stderr);

/** This function tells if a folder is a mount point, from the mounts of this process. The fifth field is the mount point. */
const mounted = (folder: string): boolean => readFileSync("/proc/self/mountinfo", "utf8").split("\n").some((line) => line.split(" ")[4] === folder);

// The fault layer opens its lower folder at its start. Thus it starts after the mount of LazyFS, else it holds the folder below it.
let faultfs: ReturnType<typeof spawn> | undefined;
const waitForLazyFs = setInterval(() => {
  if (!mounted("/mnt/lazy")) return;
  clearInterval(waitForLazyFs);
  faultfs = spawn("/usr/local/bin/faultfs", ["/mnt/lazy", "/mnt/disk", "-f", "-o", "allow_other"], { stdio: "inherit" });
  faultfs.on("error", (error) => {
    logLine(`faultfs did not start: ${error.message}`);
    lazyfs.kill("SIGTERM");
  });
  faultfs.on("exit", (code, signal) => {
    if (!ended) logLine(`faultfs ended: ${signal === null ? `code=${String(code)}` : `signal=${signal}`}`);
  });
}, MOUNT_POLL_MS);

let ended = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    if (ended) process.exit(0);
    faultfs?.kill(signal);
    lazyfs.kill(signal);
  });
}
lazyfs.on("error", (error) => {
  logLine(`LazyFS did not start: ${error.message}`);
  process.exit(1);
});
lazyfs.on("exit", (code, signal) => {
  ended = true;
  clearInterval(waitForLazyFs);
  if (existsSync(ARMED)) {
    writeFileSync(EXIT, signal === null ? `code=${String(code)}\n` : `signal=${signal}\n`);
    // The timer keeps this process, and with it the container, until a signal
    setInterval(() => undefined, 1 << 30);
    return;
  }
  process.exit(code ?? (signal === null ? 1 : 128 + os.signals[signal]));
});
