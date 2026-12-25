/**
 * The kill of a server with more than one process is one act: no process of the server acts on the
 * death of another one. The test starts a small server of two processes under a name of its own: a
 * parent, and a child that writes a line when its parent dies.
 */
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { killOf } from "./stop.ts";

describe("killOf", () => {
  it("refuses a text that is not the name of a process", () => {
    expect(() => killOf("a name")).toThrow('"a name" is not the name of a process');
    expect(() => killOf("$(id)")).toThrow("is not the name of a process");
    expect(() => killOf("a-name-of-16-char")).toThrow("is not the name of a process");
  });

  it("ends well when no process has the name", () => {
    const [file, ...args] = killOf("no-such-program");
    expect(() => execFileSync(file!, args)).not.toThrow();
  });
});

describe.skipIf(!existsSync("/proc/self/comm"))("killOf, on a machine with many processes", () => {
  it("starts no program to read the processes, thus it finds a process with no program in its path", async () => {
    const folder = mkdtempSync(join(tmpdir(), "kill-of-"));
    const name = `lone${process.pid}`;
    copyFileSync(realpathSync("/bin/sh"), join(folder, name));
    const server = spawn(join(folder, name), ["-c", "read x"], { stdio: ["pipe", "ignore", "ignore"] });
    try {
      const ended = new Promise((resolve) => server.once("exit", (_, signal) => resolve(signal)));
      const [, ...args] = killOf(name);
      await expect.poll(() => readFileSync(`/proc/${server.pid}/comm`, "utf8").trim(), { interval: 5 }).toBe(name);
      execFileSync("/bin/sh", args, { env: { PATH: "/no/such/folder" } });
      const alive = new Promise((resolve) => setTimeout(resolve, 1_000, "alive"));
      expect(await Promise.race([ended, alive])).toBe("SIGKILL");
    } finally {
      server.kill("SIGKILL");
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!existsSync("/proc/self/comm"))("killOf, on a program that changes the name of its main thread", () => {
  it("finds it by its first argument, and leaves the shell that names it in its script", async () => {
    const folder = mkdtempSync(join(tmpdir(), "kill-of-"));
    const name = `svc${process.pid}`;
    // Node starts through this link, and then the program gives its main thread another name, as some releases of Node do
    symlinkSync(process.execPath, join(folder, name));
    const script = `const { writeFileSync } = require("node:fs"); writeFileSync("/proc/self/comm", "another-name"); writeFileSync("up", ""); setInterval(() => {}, 1000)`;
    const shell = spawn("/bin/sh", ["-c", `${join(folder, name)} -e '${script}' & wait $!; echo $? > status; exec sleep 60`], { cwd: folder, stdio: "ignore" });
    try {
      await expect.poll(() => existsSync(join(folder, "up")), { timeout: 10_000, interval: 10 }).toBe(true);
      const [file, ...args] = killOf(name);
      execFileSync(file!, args);
      // 128 and the number of SIGKILL
      await expect.poll(() => existsSync(join(folder, "status")) && readFileSync(join(folder, "status"), "utf8").trim(), { timeout: 5_000, interval: 10 }).toBe("137");
      expect(shell.exitCode).toBeNull();
    } finally {
      shell.kill("SIGKILL");
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!existsSync("/proc/self/comm"))("killOf, on a server of two processes", () => {
  const name = `twins${process.pid}`;
  let folder = "";
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "kill-of-"));
    copyFileSync(realpathSync("/bin/sh"), join(folder, name));
  });
  afterEach(() => {
    rmSync(folder, { recursive: true, force: true });
  });

  /** The parent holds the write end of a pipe. Its child reads the pipe, thus the end of the file tells the death of the parent. */
  const SERVER = [
    "mkfifo life rest",
    "(echo child > ready; read x < life; echo parent-gone > told) &",
    "exec 3> life",
    "exec 4<> rest",
    "echo parent > up",
    "read y <&4",
  ].join("\n");

  it("lets no process act on the death of another one", async () => {
    const [file, ...args] = killOf(name);
    for (let round = 0; round < 5; round += 1) {
      execFileSync("rm", ["-f", "life", "rest", "ready", "up", "told"], { cwd: folder });
      const parent = spawn(join(folder, name), ["-c", SERVER], { cwd: folder, stdio: "ignore" });
      const ended = new Promise<NodeJS.Signals | null>((resolve) => {
        parent.once("exit", (_, signal) => {
          resolve(signal);
        });
      });
      await expect.poll(() => existsSync(join(folder, "up")) && existsSync(join(folder, "ready")), { timeout: 5_000, interval: 5 }).toBe(true);
      execFileSync(file!, args);
      expect(await ended).toBe("SIGKILL");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(existsSync(join(folder, "told"))).toBe(false);
    }
  });
});
