import type { Quantity } from "@mark1russell7/quantity";
import { valueIn } from "@mark1russell7/quantity";
import { delay } from "@mark1russell7/algebra/clock";
import type { Discovery, DiscoveryRead } from "./discovery.ts";
import { readDiscovery } from "./discovery.ts";
import type { CommandOptions, HostPorts } from "./ports.ts";
import { joinPath } from "./ports.ts";
import { stopTree } from "./processes.ts";
import type { ServiceSpec } from "./render.ts";
import { inBackground, isTime, renderSystemdTimer, renderSystemdUnit, renderTaskXml, runsUntilStop, serviceProblems, utf16le } from "./render.ts";

/** A command record is one command that a service operation started, and its result. */
export interface CommandRecord {
  readonly file: string;
  readonly args: readonly string[];
  readonly code: number;
  readonly out: string;
}

/**
 * A service outcome tells what a service operation did. An operation does not throw.
 * - `done`: each command gave 0. `commands` and `files` tell what the operation did.
 * - `failed`: a command gave a code that is not 0, or the file system failed. The problem tells which.
 * - `refused`: the spec has problems, and the operation did nothing.
 * - `unsupported`: the platform is not Windows or Linux, and the operation did nothing.
 */
export type ServiceOutcome =
  | { readonly kind: "done"; readonly commands: readonly CommandRecord[]; readonly files: readonly string[] }
  | { readonly kind: "failed"; readonly commands: readonly CommandRecord[]; readonly problem: string }
  | { readonly kind: "refused"; readonly problems: readonly string[] }
  | { readonly kind: "unsupported"; readonly platform: string };

/** A service status tells if the system has the service, its state, and the instance of the discovery file. */
export interface ServiceStatus {
  /** This flag tells if the system has the task or the unit. */
  readonly installed: boolean;
  /**
   * This text is the state that the system gives, for example `Running` or `Ready` from `schtasks`, or
   * `active` or `inactive` from `systemctl`. It is `unknown` when the system gives no state.
   */
  readonly state: string;
  /** This is the read of the discovery file, or null without a discovery path. */
  readonly instance: DiscoveryRead | null;
  /** These are the commands that the status started. */
  readonly commands: readonly CommandRecord[];
}

/** These options go with an install. */
export interface InstallOptions {
  /** True starts the service after the install. The default is true. */
  readonly start?: boolean | undefined;
}

/**
 * A clean stop asks an instance to stop, before the host stops it by force. Windows has no signal that a program can catch.
 * Thus a program on Windows stops in its stages only when the host asks it, for example through its HTTP address.
 */
export interface CleanStop {
  /** This function asks the instance of the record to stop. When it throws, the host stops the instance by force at once. */
  readonly ask: (record: Discovery) => void | Promise<void>;
  /** This time is the most that the instance can take to stop after the ask starts. The default is 10 seconds. */
  readonly wait?: Quantity | undefined;
}

/** These options go with an operation that stops the instance: the discovery file that names it. */
export interface InstanceOptions {
  /** This path is the discovery file of the instance. With it, the operation stops the process tree of a live instance. */
  readonly discovery?: string | undefined;
  /**
   * With this port and the discovery file, a stop or a removal first asks the instance to stop, and waits for its end. An
   * instance that stays gets the stop by force. On Linux, systemd sends SIGTERM first, thus the host asks only an instance that stays.
   */
  readonly cleanStop?: CleanStop | undefined;
}

/** This wait is the default time that an instance has for a clean stop, in milliseconds. */
const CLEAN_STOP_WAIT_MS = 10_000;
/** This time is the pause between two examinations of an instance that stops, in milliseconds. */
const CLEAN_STOP_POLL_MS = 100;

/** These are the files of a service on this platform. */
export interface ServicePaths {
  /** This path is the task file on Windows, or the unit on Linux. */
  readonly unit: string;
  /** This path is the timer of a daily job on Linux, or null. */
  readonly timer: string | null;
}

/** This function gives the folder of the systemd user units: `$XDG_CONFIG_HOME/systemd/user`, or `~/.config/systemd/user`. */
const unitDir = (ports: HostPorts): string => {
  const config = ports.env["XDG_CONFIG_HOME"];
  return joinPath("linux", config === undefined || config === "" ? joinPath("linux", ports.homeDir, ".config") : config, "systemd", "user");
};

/** This function gives the files of a service on the platform of the ports. */
export const servicePaths = (spec: ServiceSpec, ports: HostPorts): ServicePaths => {
  if (ports.platform === "win32") return { unit: joinPath("win32", spec.stateDir, `${spec.name}.task.xml`), timer: null };
  const dir = unitDir(ports);
  return { unit: joinPath("linux", dir, `${spec.name}.service`), timer: runsUntilStop(spec.start) ? null : joinPath("linux", dir, `${spec.name}.timer`) };
};

/** This function gives the unit that `systemctl` enables: the timer of a daily job, or the service. */
const enabledUnit = (spec: ServiceSpec): string => (runsUntilStop(spec.start) ? `${spec.name}.service` : `${spec.name}.timer`);

/**
 * This text goes with a failure of `schtasks` for a spec in the background. Task Scheduler refuses a boot trigger
 * and an S4U logon from a shell that is not elevated: `Access is denied`, with the code 1 (Windows 11, 2026-11).
 */
const ELEVATION =
  "Task Scheduler refuses a boot trigger and an S4U logon from a shell that is not elevated: start the same operation in a shell of an administrator";

/** systemd-logind keeps an empty file with the name of each user whose linger is on in this folder. Each user can read it. */
const LINGER_DIR = "/var/lib/systemd/linger";

/** This function gives the ID of the user as text. Ports with no ID give the shell text that finds it. */
const userId = (ports: HostPorts): string => String(ports.uid?.() ?? "$(id -u)");

/** This function gives the name of the user. A user with no name, for example in a container, gives its ID. */
const userName = (ports: HostPorts): string => {
  try {
    return ports.user();
  } catch {
    return userId(ports);
  }
};

/** This function tells if the environment of the host names the user manager of systemd. A login session sets these variables. */
const knowsUserManager = (ports: HostPorts): boolean => [ports.env["XDG_RUNTIME_DIR"], ports.env["DBUS_SESSION_BUS_ADDRESS"]].some((value) => (value ?? "") !== "");

/**
 * This function gives the options of a command. A `systemctl --user` in a shell with no login session gets the runtime folder of the
 * user, `/run/user/<uid>`. Without it, `systemctl` does not find the user manager. Each other command gets no options.
 */
const optionsOf = (ports: HostPorts, file: string): CommandOptions | undefined => {
  const uid = ports.platform === "linux" && file === "systemctl" && !knowsUserManager(ports) ? ports.uid?.() : null;
  return uid === null || uid === undefined ? undefined : { env: { XDG_RUNTIME_DIR: `/run/user/${uid}` } };
};

/**
 * This function tells if the linger of the user is on. It reads the file of systemd-logind and starts no command, because
 * `loginctl` can fail in a shell with no login session. A read that fails gives false, thus the install then asks for the linger.
 */
const lingerIsOn = async (ports: HostPorts): Promise<boolean> => {
  try {
    return (await ports.files.read(joinPath("linux", LINGER_DIR, userName(ports)))) !== null;
  } catch (error) {
    ports.logger?.log("warn", `the read of the linger failed: ${problemOf(error)}`, { problem: problemOf(error) });
    return false;
  }
};

/** This function gives the path of `conhost.exe` from `SystemRoot`. Without it, Task Scheduler expands `%SystemRoot%` at the start. */
const conhostPath = (ports: HostPorts): string => joinPath("win32", ports.env["SystemRoot"] ?? "%SystemRoot%", "System32", "conhost.exe");

/** A runner starts commands, and keeps a record of each. */
interface Runner {
  readonly commands: CommandRecord[];
  run(file: string, args: readonly string[]): Promise<CommandRecord>;
}

const runner = (ports: HostPorts): Runner => {
  const commands: CommandRecord[] = [];
  return {
    commands,
    async run(file, args) {
      let record: CommandRecord;
      try {
        const result = await ports.commands.run(file, args, optionsOf(ports, file));
        record = { file, args, code: result.code, out: result.out.trim() };
      } catch (error) {
        record = { file, args, code: 127, out: error instanceof Error ? error.message : String(error) };
      }
      commands.push(record);
      ports.logger?.log(record.code === 0 ? "debug" : "warn", `${file} ${args.join(" ")} gave the code ${record.code}`, { ...record });
      return record;
    },
  };
};

const failed = (commands: readonly CommandRecord[], record: CommandRecord, note: string | null): ServiceOutcome => ({
  kind: "failed",
  commands,
  problem: `${record.file} ${record.args.join(" ")} gave the code ${record.code}${record.out === "" ? "" : `: ${record.out}`}${note === null ? "" : ` (${note})`}`,
});

/** This function gives the note of a failed command on Linux: the command that repairs the cause, or that finds it. A program that is not found gives null. */
const linuxNote = (spec: ServiceSpec, ports: HostPorts, record: CommandRecord): string | null => {
  if (record.code === 127) return null;
  if (record.file === "loginctl")
    return `this shell cannot set the linger of the user: run "sudo loginctl enable-linger ${userName(ports)}", then start the same operation again`;
  if (record.out.includes("Failed to connect to"))
    return knowsUserManager(ports) || optionsOf(ports, record.file) !== undefined
      ? `the user manager of systemd does not answer: run "sudo systemctl start user@${userId(ports)}.service", then start the same operation again`
      : 'this shell does not know the user manager of systemd: run "export XDG_RUNTIME_DIR=/run/user/$(id -u)", then start the same operation again';
  return `run "systemctl --user status ${enabledUnit(spec)}" to find the cause, then start the same operation again`;
};

/** This function gives the note of a failed command: the repair on Linux, the elevation of Task Scheduler for a spec in the background, or null. */
const noteOf = (spec: ServiceSpec, ports: HostPorts, record: CommandRecord): string | null => {
  if (ports.platform === "linux") return linuxNote(spec, ports, record);
  return record.file === "schtasks" && inBackground(spec) ? ELEVATION : null;
};

const problemOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * This function runs the steps of an operation. It refuses a spec with problems and a platform that
 * is not Windows or Linux, and it catches each failure of the file system.
 */
const operate = async (
  spec: ServiceSpec,
  ports: HostPorts,
  steps: (run: Runner, files: string[]) => Promise<CommandRecord | null>,
  options: InstanceOptions = {},
): Promise<ServiceOutcome> => {
  const problems = [...serviceProblems(spec), ...cleanStopProblems(options.cleanStop)];
  if (problems.length > 0) return { kind: "refused", problems };
  if (ports.platform !== "win32" && ports.platform !== "linux") return { kind: "unsupported", platform: ports.platform };
  const run = runner(ports);
  const files: string[] = [];
  try {
    const failure = await steps(run, files);
    if (failure !== null) return failed(run.commands, failure, noteOf(spec, ports, failure));
  } catch (error) {
    return { kind: "failed", commands: run.commands, problem: `the file system failed: ${problemOf(error)}` };
  }
  return { kind: "done", commands: run.commands, files };
};

/** This function gives the first record whose code is not 0, or null. */
const firstFailure = (...records: readonly CommandRecord[]): CommandRecord | null => records.find((record) => record.code !== 0) ?? null;

/**
 * This function installs a service of the user, and by default starts it. It does not throw.
 * - On Windows, it writes the task file in UTF-16 to `stateDir`, and starts `schtasks /Create /XML <file> /F`, then `schtasks /Run`.
 * - On Linux, it writes the unit (and the timer of a daily job), then starts `systemctl --user daemon-reload` and `enable`.
 *   For a spec in the background, it first reads if the linger of the user is on. It starts `loginctl enable-linger` only when it is off.
 *   In a shell with no login session, `systemctl` gets the runtime folder of the user. Thus the install finishes there when the linger is on.
 *   The problem of a failed command names the command that repairs it.
 * A second install replaces the first. Give it the ports of a test, thus no test installs a real task.
 * On Windows, Task Scheduler refuses a spec in the background from a shell that is not elevated: the problem then tells so.
 */
export const installService = (spec: ServiceSpec, ports: HostPorts, options: InstallOptions = {}): Promise<ServiceOutcome> =>
  operate(spec, ports, async (run, files) => {
    const start = options.start ?? true;
    const paths = servicePaths(spec, ports);
    if (ports.platform === "win32") {
      await ports.files.write(paths.unit, utf16le(renderTaskXml(spec, { user: ports.user(), conhost: conhostPath(ports) })));
      files.push(paths.unit);
      const created = await run.run("schtasks", ["/Create", "/TN", spec.name, "/XML", paths.unit, "/F"]);
      if (created.code !== 0 || !start) return firstFailure(created);
      return firstFailure(await run.run("schtasks", ["/Run", "/TN", spec.name]));
    }
    await ports.files.write(paths.unit, renderSystemdUnit(spec));
    files.push(paths.unit);
    const timer = renderSystemdTimer(spec);
    if (paths.timer !== null && timer !== null) {
      await ports.files.write(paths.timer, timer);
      files.push(paths.timer);
    }
    if (inBackground(spec) && !(await lingerIsOn(ports))) {
      // the linger starts the user manager at boot and keeps it after the logout. The removal keeps the linger, because other units can need it
      const lingered = await run.run("loginctl", ["enable-linger"]);
      if (lingered.code !== 0) return lingered;
    }
    const reloaded = await run.run("systemctl", ["--user", "daemon-reload"]);
    if (reloaded.code !== 0) return reloaded;
    return firstFailure(await run.run("systemctl", ["--user", "enable", ...(start ? ["--now"] : []), enabledUnit(spec)]));
  });

/** This function gives the problems of a clean stop. */
const cleanStopProblems = (cleanStop: CleanStop | undefined): string[] =>
  cleanStop?.wait === undefined || (isTime(cleanStop.wait) && valueIn(cleanStop.wait, "ms") > 0) ? [] : ["the wait of the clean stop is not a time above zero"];

/**
 * This function asks the live instance of a discovery file to stop, and waits for its end. It does not throw. An ask that
 * fails ends the wait, because the instance did not get the request. An ask with no answer ends at the wait.
 */
const askInstance = async (ports: HostPorts, options: InstanceOptions): Promise<void> => {
  const { cleanStop, discovery } = options;
  if (cleanStop === undefined || discovery === undefined) return;
  const found = await readDiscovery(discovery, ports);
  if (found.kind !== "running" || found.record.pid === ports.self.pid) return;
  const { pid } = found.record;
  const started = ports.clock.now();
  const wait = cleanStop.wait === undefined ? CLEAN_STOP_WAIT_MS : valueIn(cleanStop.wait, "ms");
  let problem: string | null = null;
  const asked = (async () => cleanStop.ask(found.record))().catch((error: unknown) => {
    problem = problemOf(error);
  });
  // an ask that fails at once gives its problem before the first pause
  await Promise.race([asked, delay(ports.clock, Math.min(CLEAN_STOP_POLL_MS, wait))]);
  while (problem === null && ports.processes.alive(pid) && ports.clock.now() - started < wait) await delay(ports.clock, CLEAN_STOP_POLL_MS);
  const took = ports.clock.now() - started;
  if (!ports.processes.alive(pid)) ports.logger?.log("info", `the instance ${pid} stopped cleanly`, { pid, took });
  else ports.logger?.log("warn", `the instance ${pid} did not stop cleanly: ${problem ?? `it runs after ${took} ms`}`, { pid, took, ...(problem === null ? {} : { problem }) });
};

/** This function stops the instance of a discovery file, when it is alive and is the same process. */
const stopInstance = async (ports: HostPorts, options: InstanceOptions): Promise<void> => {
  if (options.discovery === undefined) return;
  const found = await readDiscovery(options.discovery, ports, { clean: true });
  if (found.kind !== "running") return;
  const stopped = await stopTree(found.record.pid, ports);
  ports.logger?.log(stopped.kind === "failed" ? "warn" : "info", `the host stopped the instance ${found.record.pid}: ${stopped.kind}`, {
    pid: found.record.pid,
    outcome: stopped.kind,
  });
};

/**
 * This function removes a service. It does not throw. On Windows, it ends the task and deletes it. On
 * Linux, it disables and stops the unit, removes its files and reloads systemd. With a discovery file,
 * it then stops the process tree of an instance that stays. With a clean stop on Windows, it first disables the task and asks the instance.
 */
export const uninstallService = (spec: ServiceSpec, ports: HostPorts, options: InstanceOptions = {}): Promise<ServiceOutcome> =>
  operate(spec, ports, async (run, files) => {
    const paths = servicePaths(spec, ports);
    let failure: CommandRecord | null;
    if (ports.platform === "win32") {
      if (options.cleanStop !== undefined) {
        // without the disable, the time trigger of the task can start the program again after its clean stop
        await run.run("schtasks", ["/Change", "/TN", spec.name, "/DISABLE"]);
        await askInstance(ports, options);
      }
      // the end of a task that does not run gives a code that is not 0: it is not a failure of the removal
      await run.run("schtasks", ["/End", "/TN", spec.name]);
      failure = firstFailure(await run.run("schtasks", ["/Delete", "/TN", spec.name, "/F"]));
      await ports.files.remove(paths.unit);
    } else {
      failure = firstFailure(await run.run("systemctl", ["--user", "disable", "--now", enabledUnit(spec)]));
      if (paths.timer !== null) await run.run("systemctl", ["--user", "stop", `${spec.name}.service`]);
      await ports.files.remove(paths.unit);
      if (paths.timer !== null) await ports.files.remove(paths.timer);
      await run.run("systemctl", ["--user", "daemon-reload"]);
    }
    files.push(paths.unit, ...(paths.timer === null ? [] : [paths.timer]));
    if (ports.platform !== "win32") await askInstance(ports, options);
    await stopInstance(ports, options);
    return failure;
  }, options);

/** This function enables a service and starts it. It does not throw. On Windows, it enables the task and runs it. */
export const startService = (spec: ServiceSpec, ports: HostPorts): Promise<ServiceOutcome> =>
  operate(spec, ports, async (run) => {
    if (ports.platform === "win32") {
      const enabled = await run.run("schtasks", ["/Change", "/TN", spec.name, "/ENABLE"]);
      if (enabled.code !== 0) return enabled;
      return firstFailure(await run.run("schtasks", ["/Run", "/TN", spec.name]));
    }
    // stopService disables the unit or its timer, thus the start enables it again
    return firstFailure(await run.run("systemctl", ["--user", "enable", "--now", enabledUnit(spec)]));
  });

/**
 * This function stops a service, and keeps it stopped until `startService`. It does not throw.
 * - On Windows, it disables the task, thus its time trigger does not start it again, and ends the task.
 *   With a discovery file, it then stops the process tree of the instance. Windows has no signal that a child can catch.
 *   Thus with a clean stop, it asks the instance before the end of the task.
 * - On Linux, it disables the unit of a service at logon or at boot, or the timer of a daily job, and stops it.
 *   Thus the next login, the next boot or the next calendar time does not start it again. The stop sends SIGTERM,
 *   thus `run()` stops in its stages. A daily job that operates stops too.
 */
export const stopService = (spec: ServiceSpec, ports: HostPorts, options: InstanceOptions = {}): Promise<ServiceOutcome> =>
  operate(spec, ports, async (run) => {
    if (ports.platform === "win32") {
      const disabled = await run.run("schtasks", ["/Change", "/TN", spec.name, "/DISABLE"]);
      if (disabled.code !== 0) return disabled;
      // the end of the task stops its program at once, thus the ask comes before it
      await askInstance(ports, options);
      await run.run("schtasks", ["/End", "/TN", spec.name]);
      await stopInstance(ports, options);
      return null;
    }
    const disabled = await run.run("systemctl", ["--user", "disable", "--now", enabledUnit(spec)]);
    if (disabled.code !== 0 || runsUntilStop(spec.start)) return firstFailure(disabled);
    return firstFailure(await run.run("systemctl", ["--user", "stop", `${spec.name}.service`]));
  }, options);

/** This function gives the value of a line `Key: value` of the list of `schtasks /Query /FO LIST`. */
const listValue = (out: string, key: string): string | null => {
  for (const line of out.split(/\r?\n/)) {
    const at = line.indexOf(":");
    if (at > 0 && line.slice(0, at).trim() === key) return line.slice(at + 1).trim();
  }
  return null;
};

/**
 * This function gives the status of a service. It does not throw. A service that the system does not
 * have gives `installed: false`. A malformed or stale discovery file gives its read, and not a throw.
 */
export const serviceStatus = async (spec: ServiceSpec, ports: HostPorts, options: InstanceOptions = {}): Promise<ServiceStatus> => {
  const run = runner(ports);
  const instance = options.discovery === undefined ? null : await readDiscovery(options.discovery, ports);
  if (serviceProblems(spec).length > 0 || (ports.platform !== "win32" && ports.platform !== "linux"))
    return { installed: false, state: "unknown", instance, commands: run.commands };
  if (ports.platform === "win32") {
    const query = await run.run("schtasks", ["/Query", "/TN", spec.name, "/V", "/FO", "LIST"]);
    if (query.code !== 0) return { installed: false, state: "unknown", instance, commands: run.commands };
    return { installed: true, state: listValue(query.out, "Status") ?? "unknown", instance, commands: run.commands };
  }
  let installed: boolean;
  try {
    installed = (await ports.files.read(servicePaths(spec, ports).unit)) !== null;
  } catch {
    installed = false;
  }
  const active = await run.run("systemctl", ["--user", "is-active", `${spec.name}.service`]);
  const state = active.out.split(/\r?\n/)[0]?.trim() ?? "";
  return { installed, state: state === "" ? "unknown" : state, instance, commands: run.commands };
};
