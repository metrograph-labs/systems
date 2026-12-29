import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The start and the stop of a collector in image/compare.sh. The script starts each collector in the background, and stops it
 * with `kill` and `wait`. The comparison itself needs a privileged container (compare.test.ts), so these tests take the two
 * functions from the script and give them a collector that is a small shell script. They need no container and no kernel program.
 */
const SCRIPT = readFileSync(new URL("../image/compare.sh", import.meta.url), "utf8");
const FROM = SCRIPT.indexOf("\nnow_ms() {");
const TO = SCRIPT.indexOf("\n# 1. identity");
const FUNCTIONS = SCRIPT.slice(FROM, TO);

/** This line is the first line of a collector, and `start` waits for it. */
const BEGIN = `echo '{"ev":"begin"}'`;

/** This limit ends a run that does not end by itself, in milliseconds. It is not a measure of speed. */
const LIMIT_MS = 5_000;

/** This function runs `commands` after the functions of the script, with `collector` as the text of the collector. */
const run = (collector: string, commands: string, functions = FUNCTIONS) => {
  const folder = mkdtempSync(join(tmpdir(), "prober-stop-"));
  try {
    const program = join(folder, "prober-rust");
    writeFileSync(program, `#!/bin/sh\n${collector}\n`);
    chmodSync(program, 0o755);
    const text = `set -eu\nNS=1\nwork=${folder}\n${functions.replaceAll("/opt/prober", folder)}\n${commands}\n`;
    const exit = spawnSync("/bin/sh", ["-c", text], { encoding: "utf8", timeout: LIMIT_MS, killSignal: "SIGKILL" });
    return { status: exit.status, stdout: exit.stdout, stderr: exit.stderr, error: exit.error?.message };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
};

const CLEAN = { status: 0, stdout: "stopped\n", stderr: "", error: undefined };

// The script needs GNU date and jq, as its image and the runners of CI have them. The prober operates on Linux only.
describe.skipIf(process.platform !== "linux")("the stop of a collector in the comparison script", () => {
  it("reads the two functions of the script", () => {
    expect(FROM).toBeGreaterThan(0);
    expect(TO).toBeGreaterThan(FROM);
    expect(FUNCTIONS).toMatch(/\nstart\(\) \{/);
    expect(FUNCTIONS).toMatch(/\nstop\(\) \{/);
  });

  // The stop can come before the collector has its trap, after its trap, or after its end. For a child that a signal ended,
  // dash writes "Terminated" from `wait`. For a child that is gone, `kill` writes an error. The first collector ends only after
  // `start` returned: for a collector that ends before, `start` can give a failure, and that is correct.
  it("writes no message of the shell to stderr at each moment of the stop", () => {
    // each collector also ends when its folder is gone, thus a run that the limit stopped leaves no process
    const collectors = [
      `${BEGIN}; while [ -e "$0" ] && ! [ -e "$0.end" ]; do sleep 0.01; done; exit 0`,
      `${BEGIN}; exec sleep 30`,
      `${BEGIN}; trap 'exit 0' TERM; while [ -e "$0" ]; do sleep 0.01; done`,
      `trap 'exit 3' TERM; ${BEGIN}; while [ -e "$0" ]; do sleep 0.01; done`,
    ];
    for (const collector of collectors) {
      for (const pause of ["", "sleep 0.01; ", "sleep 0.03; "]) {
        // the moment of the stop is not the same in each round
        for (let round = 0; round < 4; round += 1) {
          expect(run(collector, `start rust; : >"$work/prober-rust.end"; ${pause}stop "$pid"; echo stopped`), `${collector}, ${pause}round ${round}`).toEqual(CLEAN);
        }
      }
    }
  }, 48 * LIMIT_MS);

  // The collector stops itself after the script started it, and before the next command of the script. The script then has
  // a child that ended by a signal, and `wait` gives 143. With `set -e`, that code can end the whole comparison.
  it("ends the run with no error when the collector stopped itself just after its start", () => {
    const next = "\tpid=$!\n";
    expect(FUNCTIONS.split(next)).toHaveLength(2);
    const functions = FUNCTIONS.replace(next, () => `\twhile kill -0 "$!" 2>/dev/null; do sleep 0.01; done\n${next}`);
    expect(run(`${BEGIN}; kill -TERM "$$"`, `start rust; stop "$pid"; echo stopped`, functions)).toEqual(CLEAN);
  });

  it("gives the failure of a collector that ended before its first line, and does not wait for that line", () => {
    const end = run(`printf broken >&2; kill -TERM "$$"`, `start rust; echo started`);
    expect(end).toEqual({ status: 1, stdout: `{"failed":"rust","why":"broken"}\n`, stderr: "", error: undefined });
  });
});
