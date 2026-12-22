/**
 * The kill of a server with more than one process is one act: no process of the server acts on the
 * death of another one. The test starts a small server of two processes under a name of its own: a
 * parent, and a child that writes a line when its parent dies.
 */
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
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
