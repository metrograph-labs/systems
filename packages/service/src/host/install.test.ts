import { delay } from "@mark1russell7/algebra/clock";
import { describe, expect, it } from "vitest";
import { testLogger } from "../fakes.ts";
import type { Discovery } from "./discovery.ts";
import type { FakeHostOptions } from "./fakes.ts";
import { fakeHost } from "./fakes.ts";
import { installService, servicePaths, serviceStatus, startService, stopService, uninstallService } from "./install.ts";
import type { ServiceSpec } from "./render.ts";

const WALL = 1_000_000_000_000;

const winSpec: ServiceSpec = {
  name: "demo-host",
  description: "Demo host",
  program: "Z:\\Node Runtime\\node.exe",
  args: ["Z:\\demo dir\\group.js"],
  start: "logon",
  restart: { after: { value: 1, unit: "min" } },
  stateDir: "Z:\\state dir",
};
const linuxSpec: ServiceSpec = { ...winSpec, program: "/usr/bin/node", args: ["/srv/demo/group.js"], stateDir: "/home/test/.demo" };
const dailySpec: ServiceSpec = { ...linuxSpec, name: "demo-job", start: { daily: "06:30" }, restart: null };

const windows = (options: FakeHostOptions = {}) => fakeHost({ platform: "win32", env: { SystemRoot: "Z:\\Windows" }, user: "HOST\\test", homeDir: "Z:\\home", ...options });
const calls = (host: { commands: ReadonlyArray<{ file: string; args: readonly string[] }> }): string[] =>
  host.commands.map((command) => [command.file, ...command.args].join(" "));
const TASK_FILE = "Z:\\state dir\\demo-host.task.xml";

describe("installService on Windows", () => {
  it("writes the task file in UTF-16, creates the task and runs it", async () => {
    const host = windows();
    const outcome = await installService(winSpec, host.ports);
    expect(outcome.kind).toBe("done");
    expect(outcome.kind === "done" && outcome.files).toEqual([TASK_FILE]);
    expect(calls(host)).toEqual([`schtasks /Create /TN demo-host /XML ${TASK_FILE} /F`, "schtasks /Run /TN demo-host"]);
    const bytes = host.files.get(TASK_FILE);
    if (!(bytes instanceof Uint8Array)) throw new Error("the task file is not bytes");
    expect([bytes[0], bytes[1]]).toEqual([0xff, 0xfe]);
    const xml = new TextDecoder("utf-16le").decode(bytes.slice(2));
    expect(xml).toContain("<Command>Z:\\Windows\\System32\\conhost.exe</Command>");
    expect(xml).toContain("<UserId>HOST\\test</UserId>");
    expect(xml).toContain("<Interval>PT1M</Interval>");
  });

  it("does not run the task without start, and gives failed with the output of schtasks", async () => {
    const quiet = windows();
    expect((await installService(winSpec, quiet.ports, { start: false })).kind).toBe("done");
    expect(calls(quiet)).toEqual([`schtasks /Create /TN demo-host /XML ${TASK_FILE} /F`]);
    const denied = windows({ answer: (command) => (command.args[0] === "/Create" ? { code: 1, out: "ERROR: Access is denied.\r\n" } : undefined) });
    const outcome = await installService(winSpec, denied.ports);
    expect(outcome).toEqual({
      kind: "failed",
      commands: [{ file: "schtasks", args: ["/Create", "/TN", "demo-host", "/XML", TASK_FILE, "/F"], code: 1, out: "ERROR: Access is denied." }],
      problem: `schtasks /Create /TN demo-host /XML ${TASK_FILE} /F gave the code 1: ERROR: Access is denied.`,
    });
  });

  it("tells to elevate when Task Scheduler refuses a task in the background", async () => {
    const denied = windows({ answer: (command) => (command.args[0] === "/Create" ? { code: 1, out: "ERROR: Access is denied.\r\n" } : undefined) });
    const outcome = await installService({ ...winSpec, start: "boot" }, denied.ports);
    expect(outcome.kind === "failed" && outcome.problem).toBe(
      `schtasks /Create /TN demo-host /XML ${TASK_FILE} /F gave the code 1: ERROR: Access is denied. ` +
        "(Task Scheduler refuses a boot trigger and an S4U logon from a shell that is not elevated: start the same operation in a shell of an administrator)",
    );
    const bytes = denied.files.get(TASK_FILE);
    if (!(bytes instanceof Uint8Array)) throw new Error("the task file is not bytes");
    const xml = new TextDecoder("utf-16le").decode(bytes.slice(2));
    expect(xml).toContain("<BootTrigger>");
    expect(xml).toContain("<LogonType>S4U</LogonType>");
    const stopped = windows({ answer: (command) => (command.args[0] === "/Change" ? { code: 1, out: "ERROR: Access is denied." } : undefined) });
    const stop = await stopService({ ...winSpec, start: "boot" }, stopped.ports);
    expect(stop.kind === "failed" && stop.problem.endsWith("start the same operation in a shell of an administrator)")).toBe(true);
  });

  it("refuses a spec with problems and an unknown platform, and does nothing", async () => {
    const host = windows();
    expect(await installService({ ...winSpec, name: "bad name" }, host.ports)).toEqual({
      kind: "refused",
      problems: ['the name "bad name" is not letters, digits, ".", "_" and "-"'],
    });
    const mac = fakeHost({ platform: "darwin" });
    expect(await installService(linuxSpec, mac.ports)).toEqual({ kind: "unsupported", platform: "darwin" });
    expect(host.commands).toEqual([]);
    expect(mac.commands).toEqual([]);
    expect(host.files.size + mac.files.size).toBe(0);
  });

  it("gives failed and not a throw when the file system fails", async () => {
    const host = windows();
    host.failFiles = () => true;
    expect(await installService(winSpec, host.ports)).toEqual({ kind: "failed", commands: [], problem: `the file system failed: the fake write of ${TASK_FILE} failed` });
  });
});

describe("the other operations on Windows", () => {
  const live = (host: ReturnType<typeof windows>): void => {
    host.processes.set(4242, WALL - 60_000);
    host.files.set("Z:\\state dir\\demo.json", JSON.stringify({ pid: 4242, startedAt: new Date(WALL - 60_000).toISOString() }));
  };

  it("uninstall ends and deletes the task, removes its file and stops the tree of the instance", async () => {
    const host = windows();
    await installService(winSpec, host.ports);
    live(host);
    host.commands.length = 0;
    const outcome = await uninstallService(winSpec, host.ports, { discovery: "Z:\\state dir\\demo.json" });
    expect(outcome.kind).toBe("done");
    expect(calls(host)).toEqual(["schtasks /End /TN demo-host", "schtasks /Delete /TN demo-host /F", "taskkill /T /F /PID 4242"]);
    expect(host.files.has(TASK_FILE)).toBe(false);
    expect(host.processes.has(4242)).toBe(false);
  });

  it("stop disables the task first, thus its time trigger does not start it again", async () => {
    const host = windows();
    live(host);
    expect((await stopService(winSpec, host.ports, { discovery: "Z:\\state dir\\demo.json" })).kind).toBe("done");
    expect(calls(host)).toEqual(["schtasks /Change /TN demo-host /DISABLE", "schtasks /End /TN demo-host", "taskkill /T /F /PID 4242"]);
  });

  it("start enables the task and runs it", async () => {
    const host = windows();
    expect((await startService(winSpec, host.ports)).kind).toBe("done");
    expect(calls(host)).toEqual(["schtasks /Change /TN demo-host /ENABLE", "schtasks /Run /TN demo-host"]);
  });

  it("status reads the Status line of schtasks, and the discovery file without a throw", async () => {
    const host = windows({
      answer: (command) =>
        command.args[0] === "/Query" ? { code: 0, out: "\r\nFolder: \\\r\nTaskName:      \\demo-host\r\nStatus:        Running\r\nLogon Mode: Interactive only\r\n" } : undefined,
    });
    host.files.set("Z:\\state dir\\demo.json", "{");
    const status = await serviceStatus(winSpec, host.ports, { discovery: "Z:\\state dir\\demo.json" });
    expect(status.installed).toBe(true);
    expect(status.state).toBe("Running");
    expect(status.instance?.kind).toBe("malformed");
    expect(calls(host)).toEqual(["schtasks /Query /TN demo-host /V /FO LIST"]);
    const missing = windows({ answer: () => ({ code: 1, out: "ERROR: The system cannot find the file specified." }) });
    expect(await serviceStatus(winSpec, missing.ports)).toEqual({
      installed: false,
      state: "unknown",
      instance: null,
      commands: [{ file: "schtasks", args: ["/Query", "/TN", "demo-host", "/V", "/FO", "LIST"], code: 1, out: "ERROR: The system cannot find the file specified." }],
    });
  });
});

describe("the clean stop of an instance", () => {
  const DISCOVERY = "/state/demo.json";
  const record: Discovery = { pid: 4242, startedAt: new Date(WALL - 60_000).toISOString(), port: 80, url: null };
  /** This function gives a host with a live instance. */
  const withInstance = (platform: "win32" | "linux") => {
    const logger = testLogger();
    const host = windows({ platform, logger });
    host.processes.set(4242, WALL - 60_000);
    host.files.set(DISCOVERY, JSON.stringify(record));
    return { host, logger };
  };
  /** This function moves the clock in steps until the operation ends. */
  const finish = async <T,>(host: ReturnType<typeof fakeHost>, work: Promise<T>): Promise<T> => {
    let ended = false;
    void work.finally(() => (ended = true));
    for (let turn = 0; turn < 500 && !ended; turn += 1) {
      await host.settle();
      if (!ended) await host.clock.advance(100);
    }
    return work;
  };

  it("asks the instance after the disable and before the end of the task, and does not stop it by force", async () => {
    const { host, logger } = withInstance("win32");
    const asked: Discovery[] = [];
    const ask = (found: Discovery): void => {
      asked.push(found);
      expect(calls(host)).toEqual(["schtasks /Change /TN demo-host /DISABLE"]);
      void delay(host.ports.clock, 3000).then(() => host.processes.delete(4242));
    };
    expect((await finish(host, stopService(winSpec, host.ports, { discovery: DISCOVERY, cleanStop: { ask } }))).kind).toBe("done");
    expect(asked).toEqual([record]);
    expect(calls(host)).toEqual(["schtasks /Change /TN demo-host /DISABLE", "schtasks /End /TN demo-host"]);
    expect(host.clock.now()).toBeGreaterThanOrEqual(3000);
    expect(host.clock.now()).toBeLessThan(3500);
    expect(logger.messages("info")).toContain("the instance 4242 stopped cleanly");
    expect(host.files.has(DISCOVERY)).toBe(false);
  });

  it("stops the instance by force after the wait, also when the ask gives no answer", async () => {
    const { host, logger } = withInstance("win32");
    const cleanStop = { ask: () => new Promise<void>(() => {}), wait: { value: 2, unit: "s" } } as const;
    expect((await finish(host, stopService(winSpec, host.ports, { discovery: DISCOVERY, cleanStop }))).kind).toBe("done");
    expect(host.clock.now()).toBeGreaterThanOrEqual(2000);
    expect(host.clock.now()).toBeLessThan(2500);
    expect(calls(host).at(-1)).toBe("taskkill /T /F /PID 4242");
    expect(logger.messages("warn")).toContain("the instance 4242 did not stop cleanly: it runs after 2000 ms");
  });

  it("stops the instance by force at once when the ask fails", async () => {
    for (const ask of [() => Promise.reject(new Error("no answer")), () => { throw new Error("no answer"); }]) {
      const { host, logger } = withInstance("win32");
      expect((await finish(host, stopService(winSpec, host.ports, { discovery: DISCOVERY, cleanStop: { ask } }))).kind).toBe("done");
      expect(host.clock.now()).toBeLessThan(500);
      expect(calls(host).at(-1)).toBe("taskkill /T /F /PID 4242");
      expect(logger.messages("warn")).toContain("the instance 4242 did not stop cleanly: no answer");
    }
  });

  it("disables the task before the ask of a removal", async () => {
    const { host } = withInstance("win32");
    const cleanStop = { ask: () => void host.processes.delete(4242) };
    expect((await finish(host, uninstallService(winSpec, host.ports, { discovery: DISCOVERY, cleanStop }))).kind).toBe("done");
    expect(calls(host)).toEqual(["schtasks /Change /TN demo-host /DISABLE", "schtasks /End /TN demo-host", "schtasks /Delete /TN demo-host /F"]);
  });

  it("asks on Linux only an instance that stays after the stop of systemd", async () => {
    const { host } = withInstance("linux");
    let asks = 0;
    const cleanStop = { ask: () => { asks += 1; host.processes.delete(4242); } };
    expect((await finish(host, uninstallService(linuxSpec, host.ports, { discovery: DISCOVERY, cleanStop }))).kind).toBe("done");
    expect({ asks, signals: host.signals }).toEqual({ asks: 1, signals: [] });
    const ended = withInstance("linux").host;
    ended.processes.delete(4242);
    await finish(ended, uninstallService(linuxSpec, ended.ports, { discovery: DISCOVERY, cleanStop }));
    expect(asks).toBe(1);
  });

  it("refuses a wait that is not a time, and asks no instance without a discovery file", async () => {
    const { host } = withInstance("win32");
    let asks = 0;
    const ask = (): void => void (asks += 1);
    expect(await stopService(winSpec, host.ports, { discovery: DISCOVERY, cleanStop: { ask, wait: { value: 0, unit: "s" } } })).toEqual({
      kind: "refused",
      problems: ["the wait of the clean stop is not a time above zero"],
    });
    expect(calls(host)).toEqual([]);
    expect((await finish(host, stopService(winSpec, host.ports, { cleanStop: { ask } }))).kind).toBe("done");
    expect(asks).toBe(0);
  });
});

describe("the operations on Linux", () => {
  it("install writes the user unit and enables it with --now", async () => {
    const host = fakeHost();
    const outcome = await installService(linuxSpec, host.ports);
    expect(outcome.kind === "done" && outcome.files).toEqual(["/home/test/.config/systemd/user/demo-host.service"]);
    expect(calls(host)).toEqual(["systemctl --user daemon-reload", "systemctl --user enable --now demo-host.service"]);
    expect(host.text("/home/test/.config/systemd/user/demo-host.service")).toContain("ExecStart=/usr/bin/node /srv/demo/group.js\n");
  });

  it("sets the linger of the user for a boot start, then enables the unit", async () => {
    const host = fakeHost();
    const boot: ServiceSpec = { ...linuxSpec, start: "boot" };
    expect((await installService(boot, host.ports)).kind).toBe("done");
    expect(calls(host)).toEqual(["loginctl enable-linger", "systemctl --user daemon-reload", "systemctl --user enable --now demo-host.service"]);
    host.commands.length = 0;
    await stopService(boot, host.ports);
    expect(calls(host)).toEqual(["systemctl --user disable --now demo-host.service"]);
    host.commands.length = 0;
    await uninstallService(boot, host.ports);
    expect(calls(host)).toEqual(["systemctl --user disable --now demo-host.service", "systemctl --user daemon-reload"]);
  });

  it("does not enable the unit when the linger fails, and gives no note of Task Scheduler", async () => {
    const host = fakeHost({ answer: (command) => (command.file === "loginctl" ? { code: 1, out: "Could not enable linger: Access denied\n" } : undefined) });
    expect(await installService({ ...dailySpec, background: true }, host.ports)).toEqual({
      kind: "failed",
      commands: [{ file: "loginctl", args: ["enable-linger"], code: 1, out: "Could not enable linger: Access denied" }],
      problem:
        'loginctl enable-linger gave the code 1: Could not enable linger: Access denied (this shell cannot set the linger of the user: run "sudo loginctl enable-linger test", then start the same operation again)',
    });
  });

  const NO_BUS = "Failed to connect to user scope bus via local transport: $DBUS_SESSION_BUS_ADDRESS and $XDG_RUNTIME_DIR not defined";
  // A shell of a different user has no login session. Each `loginctl` in it fails, and `systemctl` fails without the runtime folder of the user
  const noSession = (options: FakeHostOptions = {}) =>
    fakeHost({
      uid: 1000,
      answer: ({ file, options: given }) => {
        if (file === "loginctl") return { code: 1, out: "Could not enable linger: No such device or address\n" };
        return given?.env?.["XDG_RUNTIME_DIR"] === "/run/user/1000" ? undefined : { code: 1, out: NO_BUS };
      },
      ...options,
    });
  const boot: ServiceSpec = { ...linuxSpec, start: "boot" };

  it("finishes with a loginctl that fails when the linger is on, and does not ask for it", async () => {
    const host = noSession({ files: { "/var/lib/systemd/linger/test": "" } });
    expect(await installService(boot, host.ports)).toMatchObject({ kind: "done", files: ["/home/test/.config/systemd/user/demo-host.service"] });
    expect(calls(host)).toEqual(["systemctl --user daemon-reload", "systemctl --user enable --now demo-host.service"]);
    host.commands.length = 0;
    for (const operation of [stopService, startService, uninstallService]) expect((await operation(boot, host.ports)).kind).toBe("done");
  });

  it("does not change the environment of a command when the shell has a login session", async () => {
    for (const env of [{ XDG_RUNTIME_DIR: "/run/user/7" }, { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/7/bus" }]) {
      const host = fakeHost({ uid: 1000, env });
      await installService(boot, host.ports);
      expect(host.commands.map((command) => command.options)).toEqual([undefined, undefined, undefined]);
    }
  });

  it("asks for the linger when only a different user has it, when the read fails and when the user has no name", async () => {
    const other = noSession({ files: { "/var/lib/systemd/linger/other": "" } });
    const logger = testLogger();
    const unread = noSession({ files: { "/var/lib/systemd/linger/test": "" }, logger });
    unread.failFiles = (operation) => operation === "read";
    const noName = noSession();
    const nameless = {
      ...noName,
      ports: {
        ...noName.ports,
        user: () => {
          throw new Error("no entry for the user");
        },
      },
    };
    for (const [host, name] of [[other, "test"], [unread, "test"], [nameless, "1000"]] as const) {
      expect(await installService(boot, host.ports)).toMatchObject({ kind: "failed", problem: expect.stringContaining(`run "sudo loginctl enable-linger ${name}"`) });
      expect(calls(host)).toEqual(["loginctl enable-linger"]);
    }
    expect(logger.messages("warn")).toContain("the read of the linger failed: the fake read of /var/lib/systemd/linger/test failed");
  });

  it("names no command when the program is not found", async () => {
    const host = fakeHost({ answer: () => ({ code: 127, out: "spawn systemctl ENOENT" }) });
    expect(await installService(linuxSpec, host.ports)).toMatchObject({ kind: "failed", problem: "systemctl --user daemon-reload gave the code 127: spawn systemctl ENOENT" });
  });

  it.each([
    ["a shell with no runtime folder", {}, "Failed to connect to user scope bus", 'run "export XDG_RUNTIME_DIR=/run/user/$(id -u)"'],
    ["a user manager that does not run", { XDG_RUNTIME_DIR: "/run/user/1000" }, "Failed to connect to user scope bus", 'run "sudo systemctl start user@$(id -u).service"'],
    ["a different fault of a unit", { XDG_RUNTIME_DIR: "/run/user/1000" }, "Unit demo-host.service is masked.", 'run "systemctl --user status demo-host.service"'],
  ])("names the command that repairs %s", async (_name, env, out, repair) => {
    for (const verb of ["daemon-reload", "enable"]) {
      const host = fakeHost({ env, answer: (command) => (command.args.includes(verb) ? { code: 1, out } : undefined) });
      const outcome = await installService(linuxSpec, host.ports);
      if (outcome.kind !== "failed") throw new Error("the install did not fail");
      expect(outcome.problem.startsWith(`systemctl --user ${verb}`)).toBe(true);
      expect(outcome.problem).toContain(repair);
    }
  });

  it("puts the units in XDG_CONFIG_HOME, and enables the timer of a daily job", async () => {
    const host = fakeHost({ env: { XDG_CONFIG_HOME: "/xdg" } });
    expect(servicePaths(dailySpec, host.ports)).toEqual({ unit: "/xdg/systemd/user/demo-job.service", timer: "/xdg/systemd/user/demo-job.timer" });
    await installService(dailySpec, host.ports, { start: false });
    expect(calls(host)).toEqual(["systemctl --user daemon-reload", "systemctl --user enable demo-job.timer"]);
    expect(host.text("/xdg/systemd/user/demo-job.timer")).toContain("OnCalendar=*-*-* 06:30:00\n");
  });

  it("uninstall disables and stops the unit, removes its files and reloads", async () => {
    const host = fakeHost();
    await installService(dailySpec, host.ports);
    host.commands.length = 0;
    expect((await uninstallService(dailySpec, host.ports)).kind).toBe("done");
    expect(calls(host)).toEqual(["systemctl --user disable --now demo-job.timer", "systemctl --user stop demo-job.service", "systemctl --user daemon-reload"]);
    expect(host.files.size).toBe(0);
  });

  it("stop disables the unit, thus the next login does not start it, and start enables it again", async () => {
    const host = fakeHost();
    await startService(linuxSpec, host.ports);
    await stopService(linuxSpec, host.ports);
    expect(calls(host)).toEqual(["systemctl --user enable --now demo-host.service", "systemctl --user disable --now demo-host.service"]);
  });

  it("stop disables the timer of a daily job, and stops a job that operates", async () => {
    const host = fakeHost();
    expect((await stopService(dailySpec, host.ports)).kind).toBe("done");
    await startService(dailySpec, host.ports);
    expect(calls(host)).toEqual([
      "systemctl --user disable --now demo-job.timer",
      "systemctl --user stop demo-job.service",
      "systemctl --user enable --now demo-job.timer",
    ]);
  });

  it("stop gives the failure of the disable, and does not go on", async () => {
    const host = fakeHost({ answer: (command) => (command.args[1] === "disable" ? { code: 1, out: "Failed to disable unit\n" } : undefined) });
    expect((await stopService(dailySpec, host.ports)).kind).toBe("failed");
    expect(calls(host)).toEqual(["systemctl --user disable --now demo-job.timer"]);
  });

  it("status tells the unit file and the state of is-active", async () => {
    const host = fakeHost({ answer: (command) => (command.args[1] === "is-active" ? { code: 3, out: "inactive\n" } : undefined) });
    expect(await serviceStatus(linuxSpec, host.ports)).toEqual({
      installed: false,
      state: "inactive",
      instance: null,
      commands: [{ file: "systemctl", args: ["--user", "is-active", "demo-host.service"], code: 3, out: "inactive" }],
    });
    await installService(linuxSpec, host.ports);
    expect((await serviceStatus(linuxSpec, host.ports)).installed).toBe(true);
  });
});
