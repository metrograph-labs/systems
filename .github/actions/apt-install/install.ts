/**
 * This script is the step of the action `apt-install`. It installs Ubuntu packages, and it tries again after a failure.
 * It reads `PACKAGES`, `UPDATE`, `TRIES`, `WAIT` and `LIMIT` from the environment.
 * Each command of `apt-get` has a time limit. A command that hangs counts as a failure, thus the next try starts.
 */
import { spawnSync } from "node:child_process";
import { env, exit, stdout } from "node:process";

const { PACKAGES = "", UPDATE = "false", TRIES = "5", WAIT = "30", LIMIT = "240" } = env;
const packages = PACKAGES.split(/\s+/u).filter((name) => name !== "");
const tries = Number(TRIES);

/** `timeout` ends with 124 when the limit passes, and with 137 when it stops the command with `KILL`. */
const LIMIT_CODES: readonly number[] = [124, 137];

/** This function starts a command as root with the time limit and gives its exit code. The limit applies as root, because the signal must reach `apt-get` and its child programs. */
const limited = (...command: readonly string[]): number => spawnSync("sudo", ["timeout", "-k", "10", LIMIT, ...command], { stdio: "inherit" }).status ?? 1;

/** This function does one try and gives the first exit code that is not 0, or 0. */
const install = (): number => (UPDATE === "true" ? limited("apt-get", "update", "-qq") : 0) || limited("apt-get", "install", "-y", "-qq", ...packages);

for (let current = 1; ; current += 1) {
  const code = install();
  if (code === 0) break;
  const reason = LIMIT_CODES.includes(code) ? `passed its limit of ${LIMIT} s` : `failed with exit code ${code}`;
  if (current >= tries) {
    stdout.write(`::error title=Apt install::the install of ${PACKAGES} ${reason}, and this was try ${current} of ${tries}\n`);
    exit(1);
  }
  stdout.write(`::warning title=Apt install::the install of ${PACKAGES} ${reason} (try ${current} of ${tries}), thus the action waits ${WAIT} s\n`);
  // A stopped install can leave a package that is not configured.
  limited("dpkg", "--configure", "-a");
  spawnSync("sleep", [WAIT], { stdio: "inherit" });
}
