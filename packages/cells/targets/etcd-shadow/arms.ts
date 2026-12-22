/**
 * The programs and the arms of the agreement test of Shadow (SYS-89), on Ubuntu 24.04.
 *
 * - `node arms.ts build` builds etcd into /tmp/etcd-shadow, and it installs Shadow into ~/.local, its default.
 * - `node arms.ts run FOLDER` operates the three arms, and it writes their lines into the folder:
 *   linux.jsonl is the kernel of the runner. shadow-a.jsonl and shadow-b.jsonl are two runs on Shadow with one seed.
 *
 * The runner has Rust, and a Go that gets the toolchain of GOTOOLCHAIN.
 */
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const ETCD_TAG = "v3.6.15";
/** The toolchain that etcd v3.6.15 names in its file .go-version. */
const GO = "go1.26.8";
const SHADOW_TAG = "v3.3.0";
const SHADOW_COMMIT = "5a05740bad995b6dbb90b8a16effecf59eceee09";
/** The folder of the programs. shadow.yaml has the same paths. */
const OUT = "/tmp/etcd-shadow";
/** The count of leases of each arm. shadow.yaml has the same count. */
export const ARM_LEASES = 60;

const CALL = `	if err := kac.SetKeepAlivePeriod(30 * time.Second); err != nil {
		return nil, fmt.Errorf("SetKeepAlivePeriod failed, %w", err)
	}
`;

/**
 * This function removes the keep-alive period from the listener of etcd. Shadow does not have that socket
 * option, and the example of Shadow removes the same call. Each arm uses this binary, thus the change is not
 * a difference between the arms.
 */
export const withoutKeepAlivePeriod = (source: string): string => {
  if (source.split(CALL).length !== 2) throw new Error("keepalive_listener.go does not have the call that this function removes");
  return source.replace(CALL, "").replace('	"time"\n', "");
};

const run = (command: string, args: readonly string[], cwd?: string, env: Record<string, string> = {}): void => {
  execFileSync(command, args, { stdio: "inherit", cwd, env: { ...process.env, ...env } });
};

const clone = (tag: string, url: string, folder: string): void => run("git", ["clone", "--quiet", "--depth", "1", "--branch", tag, url, folder]);

const build = (): void => {
  const work = mkdtempSync(join(tmpdir(), "etcd-shadow-"));
  mkdirSync(OUT, { recursive: true });
  const etcd = join(work, "etcd");
  clone(ETCD_TAG, "https://github.com/etcd-io/etcd.git", etcd);
  const listener = join(etcd, "client/pkg/transport/keepalive_listener.go");
  writeFileSync(listener, withoutKeepAlivePeriod(readFileSync(listener, "utf8")));
  // Shadow puts its library into a program with LD_PRELOAD. Thus the program is dynamic, and Go needs cgo for that
  run("go", ["build", "-trimpath", "-o", join(OUT, "etcd"), "."], join(etcd, "server"), { GOTOOLCHAIN: GO, CGO_ENABLED: "1" });
  const kind = execFileSync("file", [join(OUT, "etcd")], { encoding: "utf8" });
  if (!kind.includes("dynamically linked")) throw new Error(`etcd is not dynamic, thus Shadow cannot operate it: ${kind}`);
  copyFileSync(join(import.meta.dirname, "leases.py"), join(OUT, "leases.py"));

  const shadow = join(work, "shadow");
  clone(SHADOW_TAG, "https://github.com/shadow/shadow.git", shadow);
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: shadow, encoding: "utf8" }).trim();
  if (commit !== SHADOW_COMMIT) throw new Error(`the tag ${SHADOW_TAG} moved to ${commit}`);
  run("./setup", ["build", "--clean"], shadow);
  run("./setup", ["install"], shadow);
};

const arms = async (records: string): Promise<void> => {
  mkdirSync(records, { recursive: true });
  const url = "http://127.0.0.1:2379";
  const data = mkdtempSync(join(tmpdir(), "etcd-data-"));
  const log = openSync(join(records, "linux-etcd.log"), "w");
  const etcd = spawn(join(OUT, "etcd"), ["--name", "server", "--data-dir", data, "--listen-client-urls", url, "--advertise-client-urls", url], { stdio: ["ignore", log, log] });
  const ended = once(etcd, "exit");
  try {
    writeFileSync(join(records, "linux.jsonl"), execFileSync("python3", [join(OUT, "leases.py"), url, String(ARM_LEASES)]));
  } finally {
    etcd.kill();
    await ended;
    closeSync(log);
  }
  for (const name of ["a", "b"]) {
    const folder = join(mkdtempSync(join(tmpdir(), "shadow-")), "data");
    const output = openSync(join(records, `shadow-${name}.log`), "w");
    try {
      execFileSync(join(homedir(), ".local/bin/shadow"), ["--data-directory", folder, join(import.meta.dirname, "shadow.yaml")], { stdio: ["ignore", output, output] });
    } finally {
      closeSync(output);
      // the lines of the programs explain a run that fails
      cpSync(join(folder, "hosts"), join(records, `shadow-${name}-hosts`), { recursive: true, filter: (path) => !path.endsWith(".sock") });
    }
    const client = join(folder, "hosts/client");
    const lines = readdirSync(client).filter((file) => /^python3\..*\.stdout$/.test(file));
    writeFileSync(join(records, `shadow-${name}.jsonl`), lines.map((file) => readFileSync(join(client, file), "utf8")).join(""));
  }
};

if (import.meta.main) {
  const [command, folder] = process.argv.slice(2);
  if (command === "build") build();
  else if (command === "run" && folder !== undefined) await arms(folder);
  else throw new Error("arms.ts needs `build`, or `run` and a folder");
}
