import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("../../../.github/actions/apt-install/install.ts", import.meta.url));

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** The answer of the false `apt-get` to one install: it ends with this exit code, or it hangs. */
type Answer = number | "hang";

/**
 * This function runs the script of the action with false programs on the path. The false `apt-get` writes each call to a file
 * and gives the answers in order. The false `sleep` and the false `sudo` do not wait and need no right.
 */
const install = (answers: readonly Answer[], { tries = 3, update = false } = {}): { readonly code: number | null; readonly calls: string[]; readonly out: string } => {
  const folder = mkdtempSync(join(tmpdir(), "harness-apt-"));
  folders.push(folder);
  const program = (name: string, body: string): void => {
    writeFileSync(join(folder, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(folder, name), 0o755);
  };
  const calls = join(folder, "calls");
  program("sudo", 'exec "$@"');
  program("sleep", "exit 0");
  program("dpkg", `echo "dpkg $*" >> "${calls}"`);
  program(
    "apt-get",
    [
      `echo "apt-get $*" >> "${calls}"`,
      '[ "$1" = install ] || exit 0',
      `answers=(${answers.join(" ")})`,
      `count=$(grep -c "^apt-get install" "${calls}")`,
      'answer="${answers[$((count - 1))]:-0}"',
      // The read of a pipe with no writer hangs, and it needs no `sleep`. It ends after 5 s, thus the test also ends when the
      // script has no limit.
      `if [ "$answer" = hang ]; then mkfifo "${folder}/pipe-$count"; read -t 5 -r _ <> "${folder}/pipe-$count"; fi`,
      '[ "$answer" = hang ] && exit 3; exit "$answer"',
    ].join("\n"),
  );
  const { status, stdout } = spawnSync(process.execPath, [SCRIPT], {
    encoding: "utf8",
    timeout: 20_000,
    env: { ...process.env, PATH: `${folder}${delimiter}${process.env["PATH"] ?? ""}`, PACKAGES: "one two", UPDATE: String(update), TRIES: String(tries), WAIT: "30", LIMIT: "1" },
  });
  return { code: status, calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [], out: stdout };
};

describe.skipIf(process.platform === "win32")("the action apt-install", () => {
  it("installs the packages one time when the first try is good", () => {
    expect(install([0], { update: true })).toEqual({ code: 0, calls: ["apt-get update -qq", "apt-get install -y -qq one two"], out: "" });
  });

  it("tries again after a failure, and it configures the packages first", () => {
    const { code, calls, out } = install([100, 0]);
    expect(code).toBe(0);
    expect(calls).toEqual(["apt-get install -y -qq one two", "dpkg --configure -a", "apt-get install -y -qq one two"]);
    expect(out).toContain("failed with exit code 100 (try 1 of 3)");
  });

  it("stops an install that hangs, and the next try installs the packages", () => {
    const { code, calls, out } = install(["hang", 0]);
    expect(code).toBe(0);
    expect(calls.filter((call) => call.startsWith("apt-get"))).toHaveLength(2);
    expect(out).toContain("passed its limit of 1 s (try 1 of 3)");
  });

  it("fails after the last try", () => {
    const { code, calls, out } = install([1, 1], { tries: 2 });
    expect(code).toBe(1);
    expect(calls.filter((call) => call.startsWith("apt-get"))).toHaveLength(2);
    expect(out).toContain("::error title=Apt install::the install of one two failed with exit code 1, and this was try 2 of 2");
  });
});
