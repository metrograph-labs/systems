import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as admissionEntry from "./admission.ts";
import * as authorityEntry from "./authority.ts";
import * as authoritySqliteEntry from "./authority-sqlite.ts";
import * as electedEntry from "./elected.ts";
import * as electedSqliteEntry from "./elected-sqlite.ts";
import * as backoffEntry from "./backoff.ts";
import { retrySchedule } from "./client/core.ts";
import { statusLineJudge } from "./client/dial.ts";
import * as channelEntry from "./channel.ts";
import * as clockEntry from "./clock.ts";
import * as graphEntry from "./graph.ts";
import * as graphRunnerEntry from "./graph-runner.ts";
import * as graphLiveEntry from "./graph-live.ts";
import * as grpcEntry from "./grpc.ts";
import * as heartbeatEntry from "./heartbeat.ts";
import * as hostEntry from "./host.ts";
import * as httpEntry from "./http.ts";
import * as httpClientEntry from "./http-client.ts";
import * as httpFolderEntry from "./http-folder.ts";
import * as root from "./index.ts";
import * as limiterEntry from "./limiter.ts";
import * as browserEntry from "./browser.ts";
import * as canaryEntry from "./canary.ts";
import * as rolloutEntry from "./rollout.ts";
import * as diagnosisEntry from "./diagnosis.ts";
import * as fallbackEntry from "./fallback.ts";
import * as loopEntry from "./loop.ts";
import * as removalEntry from "./removal.ts";
import * as otelEntry from "./otel.ts";
import * as rabbitEntry from "./rabbitmq.ts";
import * as redisEntry from "./redis.ts";
import * as rulesEntry from "./rules.ts";
import * as scheduleEntry from "./schedule.ts";
import * as scopeEntry from "./scope.ts";
import * as throttleEntry from "./throttle.ts";
import * as wsEntry from "./websocket.ts";
import * as livenessEntry from "./liveness.ts";
import * as readKeepEntry from "./read-keep.ts";
import * as threadEntry from "./thread.ts";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * This function follows the imports of a module that load code at run time. It gives each module
 * that it reaches: a file of the package, or the specifier of another package. An import of types
 * only loads nothing.
 */
const reach = (entry: string): { files: string[]; packages: string[] } => {
  const files = new Set<string>();
  const packages = new Set<string>();
  const visit = (file: string): void => {
    if (files.has(file)) return;
    files.add(file);
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/^(import|export)\s+(type\s+)?[^;]*?from\s+"([^"]+)"/gms)) {
      if (match[2] !== undefined) continue;
      const specifier = match[3]!;
      if (specifier.startsWith(".")) visit(resolve(dirname(file), specifier));
      else packages.add(specifier);
    }
  };
  visit(join(here, entry));
  return { files: [...files].map((file) => file.slice(here.length + 1).replaceAll("\\", "/")).sort(), packages: [...packages].sort() };
};

const SCOPE = "@mark1russell7/";

/**
 * This function gives the manifest of a package from the folders that Node searches from the file `from`. The
 * exports of a package from npm can omit `./package.json`, thus the function does not resolve that subpath.
 */
const manifestOf = (pkg: string, from: string): string => {
  for (const folder of createRequire(from).resolve.paths(pkg) ?? []) {
    const manifest = join(folder, pkg, "package.json");
    if (existsSync(manifest)) return manifest;
  }
  throw new Error(`${pkg} has no manifest in the folders of ${from}`);
};

/**
 * This function gives the file of a specifier of the scope, from the exports of its manifest. It resolves the
 * specifier from the file `from`. A package of this repository exports its source. A package from npm exports its
 * build, and the function takes its `default` or its `import` target.
 */
const sourceOf = (specifier: string, from: string = fileURLToPath(import.meta.url)): string => {
  const [scope, name, ...rest] = specifier.split("/");
  const manifest = manifestOf(`${scope}/${name}`, from);
  type Target = string | { default?: string; import?: string };
  const exports = (JSON.parse(readFileSync(manifest, "utf8")) as { exports: Record<string, Target> }).exports;
  const entry = exports[rest.length === 0 ? "." : `./${rest.join("/")}`];
  const target = typeof entry === "string" ? entry : (entry?.default ?? entry?.import);
  if (target === undefined) throw new Error(`${specifier} is not an export of its package`);
  return resolve(dirname(manifest), target);
};

/**
 * This function follows the imports that load code at run time from an entry, also into the other
 * packages of this repository. It gives each package outside this repository that it reaches, and
 * each `node:` module.
 */
const reachAll = (entry: string, from = here): string[] => {
  const files = new Set<string>();
  const outside = new Set<string>();
  const visit = (file: string): void => {
    if (files.has(file)) return;
    files.add(file);
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/^(import|export)\s+(type\s+)?[^;]*?from\s+"([^"]+)"/gms)) {
      if (match[2] !== undefined) continue;
      const specifier = match[3]!;
      if (specifier.startsWith(".")) visit(resolve(dirname(file), specifier));
      else if (specifier.startsWith(SCOPE)) visit(sourceOf(specifier, file));
      else outside.add(specifier);
    }
  };
  visit(join(from, entry));
  return [...outside].sort();
};

describe("zod is an optional peer: no entry of the service loads it (SYS-12)", () => {
  it("reaches no zod from any entry, through quantity and the replay of the algebra too", () => {
    for (const entry of ["index.ts", "testing.ts", "redis.ts", "pg.ts", "mongodb.ts", "rabbitmq.ts", "http-client.ts", "http-folder.ts", "websocket.ts", "grpc.ts", "clock.ts", "channel.ts", "throttle.ts", "heartbeat.ts", "backoff.ts", "limiter.ts", "rules.ts", "host.ts", "otel.ts", "scope.ts", "loop.ts", "schedule.ts", "diagnosis.ts", "fallback.ts", "handover.ts", "authority.ts", "authority-sqlite.ts", "elected.ts", "elected-sqlite.ts", "admission.ts", "graph-live.ts", "thread.ts", "liveness.ts", "file-log.ts", "day-log.ts", "read-keep.ts"])
      expect(reachAll(entry), entry).not.toContain("zod");
    // the root loads no other package and no node: module at run time
    expect(reachAll("index.ts")).toEqual([]);
    // the handover of ports loads no other package, and only the net module of Node: the holder accepts the connections
    expect(reachAll("handover.ts")).toEqual(["node:net"]);
    // only the entry of the trace ids loads the API of OpenTelemetry
    expect(reachAll("otel.ts")).toEqual(["@opentelemetry/api"]);
    // the negative control: the schema entry of quantity loads zod, and the search finds it
    const schema = sourceOf("@mark1russell7/quantity/schema");
    expect(reachAll(schema.slice(dirname(schema).length + 1), dirname(schema))).toContain("zod");
  });

  it("marks zod optional in the manifest, beside @grpc/grpc-js, otel-ts, sqlite, the runtime metrics, amqplib, ioredis, pg, mongodb and ws", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as {
      peerDependencies: Record<string, string>;
      peerDependenciesMeta: Record<string, { optional?: boolean }>;
    };
    expect(Object.keys(manifest.peerDependencies).sort()).toEqual(["@grpc/grpc-js", "@mark1russell7/otel-ts", "@mark1russell7/sqlite", "@opentelemetry/api", "@opentelemetry/instrumentation-runtime-node", "amqplib", "ioredis", "mongodb", "pg", "ws", "zod"]);
    // An update of the versions can narrow this range to one minor version. Then a program with another one gets an unmet peer.
    expect(manifest.peerDependencies["@mark1russell7/otel-ts"]).toBe(">=0.16.9 <0.22.0");
    expect(manifest.peerDependenciesMeta).toEqual({
      "@grpc/grpc-js": { optional: true },
      "@mark1russell7/otel-ts": { optional: true },
      "@mark1russell7/sqlite": { optional: true },
      "@opentelemetry/api": { optional: true },
      "@opentelemetry/instrumentation-runtime-node": { optional: true },
      amqplib: { optional: true },
      ioredis: { optional: true },
      mongodb: { optional: true },
      pg: { optional: true },
      ws: { optional: true },
      zod: { optional: true },
    });
  });
});

describe("the timer entries: a client in a browser can import them", () => {
  it("load only the clock of the algebra, which loads nothing: no node: module, no zod, no quantity", () => {
    expect(reach("clock.ts")).toEqual({ files: ["clock.ts"], packages: ["@mark1russell7/algebra/clock"] });
    // the heartbeat operates on the kernel of the loop core, which loads only the clock, the scope and the backoff
    const kernel = ["backoff.ts", "clock.ts", "loop-kernel.ts", "scope.ts"];
    expect(reach("loop-kernel.ts")).toEqual({ files: kernel, packages: ["@mark1russell7/algebra/clock"] });
    expect(reach("heartbeat.ts")).toEqual({ files: [...kernel, "heartbeat.ts"].sort(), packages: ["@mark1russell7/algebra/clock"] });
    expect(reach("backoff.ts")).toEqual({ files: ["backoff.ts"], packages: [] });
    // the search follows the clock into the algebra, and it finds no package and no node: module there
    for (const entry of ["clock.ts", "heartbeat.ts", "backoff.ts", "loop-kernel.ts"]) expect(reachAll(entry), entry).toEqual([]);
  });

  it("name the machine of the loop by its id, thus the kernel does not load the machine documents", async () => {
    const { LOOP_MACHINE_ID } = await import("./loop-kernel.ts");
    const { LOOP_MACHINE } = await import("./machines.ts");
    expect(LOOP_MACHINE_ID).toBe(LOOP_MACHINE.id);
  });

  it("give the clock of the algebra itself, thus a clock of either entry is the same clock", async () => {
    const algebra = await import("@mark1russell7/algebra/clock");
    expect(clockEntry.platformClock).toBe(algebra.platformClock);
    expect(clockEntry.realClock).toBe(algebra.realClock);
    expect(clockEntry.unrefClock).toBe(algebra.unrefClock);
    const testing = await import("./testing.ts");
    expect(testing.fakeClock).toBe(algebra.fakeClock);
  });

  it("give their functions, and the root gives them too", () => {
    expect(Object.keys(clockEntry).sort()).toEqual(["platformClock", "realClock", "unrefClock"]);
    expect(Object.keys(heartbeatEntry).sort()).toEqual(["detectionTime", "heartbeat"]);
    expect(Object.keys(backoffEntry).sort()).toEqual(["backoffBand", "backoffDelay", "backoffProblems", "doublingBackoff"]);
    for (const name of [...Object.keys(clockEntry), ...Object.keys(heartbeatEntry), ...Object.keys(backoffEntry)])
      expect(root, name).toHaveProperty(name);
  });

  it("keep the exports of 0.3 that moved: heartbeatDetection in the Redis entry, and replay in the root", () => {
    expect(redisEntry.heartbeatDetection).toBe(root.heartbeatDetection);
    expect(typeof root.replay).toBe("function");
  });
});

describe("the pg entry: pg is an optional peer, loaded only at the connect", () => {
  it("loads no pg at its import, and no node: module", () => {
    const { packages } = reach("pg.ts");
    expect(packages).not.toContain("pg");
    expect(packages.filter((name) => name.startsWith("node:"))).toEqual([]);
  });
});

describe("the mongodb entry: mongodb is an optional peer, loaded only at the connect", () => {
  it("loads no mongodb at its import, and no node: module", () => {
    const { packages } = reach("mongodb.ts");
    expect(packages).not.toContain("mongodb");
    expect(packages.filter((name) => name.startsWith("node:"))).toEqual([]);
  });

  it("does not load the fakes of its tests", () => {
    expect(reach("mongodb.ts").files.filter((file) => file.includes("fake"))).toEqual([]);
  });

  it("is in the manifest, for the source and for npm", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as {
      exports: Record<string, string>;
      publishConfig: { exports: Record<string, { types: string; default: string }> };
    };
    expect(manifest.exports["./mongodb"]).toBe("./src/mongodb.ts");
    expect(manifest.publishConfig.exports["./mongodb"]).toEqual({ types: "./build/mongodb.d.ts", default: "./build/mongodb.js" });
  });
});

describe("the rabbitmq entry: amqplib is an optional peer, loaded only at the connect", () => {
  it("loads no amqplib at its import, and no node: module", () => {
    const { packages } = reach("rabbitmq.ts");
    expect(packages).not.toContain("amqplib");
    expect(packages.filter((name) => name.startsWith("node:"))).toEqual([]);
  });

  it("does not load the fakes of its tests", () => {
    expect(reach("rabbitmq.ts").files.filter((file) => file.includes("fake"))).toEqual([]);
  });

  it("is in the manifest, for the source and for npm", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as {
      exports: Record<string, string>;
      publishConfig: { exports: Record<string, { types: string; default: string }> };
    };
    expect(manifest.exports["./rabbitmq"]).toBe("./src/rabbitmq.ts");
    expect(manifest.publishConfig.exports["./rabbitmq"]).toEqual({ types: "./build/rabbitmq.d.ts", default: "./build/rabbitmq.js" });
  });

  it("shares the backoff of the core with the redis entry, which keeps its export of 0.5", () => {
    expect(rabbitEntry.retryBackoff).toBe(redisEntry.retryBackoff);
  });
});

describe("the http-client entry: node:http is a built-in, loaded only at the connect", () => {
  it("loads no node:http at its import, and no node: module", () => {
    const { packages } = reach("http-client.ts");
    expect(packages.filter((name) => name.startsWith("node:"))).toEqual([]);
    expect(packages.filter((name) => !name.startsWith("node:"))).toEqual(["@mark1russell7/algebra/clock", "@mark1russell7/quantity"]);
  });

  it("does not load the fakes of its tests", () => {
    expect(reach("http-client.ts").files.filter((file) => file.includes("fake"))).toEqual([]);
  });

  it("is in the manifest, for the source and for npm, beside the server edge ./http", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as {
      exports: Record<string, string>;
      publishConfig: { exports: Record<string, { types: string; default: string }> };
    };
    expect(manifest.exports["./http-client"]).toBe("./src/http-client.ts");
    expect(manifest.publishConfig.exports["./http-client"]).toEqual({ types: "./build/http-client.d.ts", default: "./build/http-client.js" });
    expect(manifest.exports["./http"]).toBe("./src/http.ts");
  });

  it("gives no function of the server edge, and the server edge gives none of the client", () => {
    for (const name of Object.keys(httpEntry)) expect(httpClientEntry, name).not.toHaveProperty(name);
    expect(httpEntry).not.toHaveProperty("httpClient");
  });
});

describe("the websocket entry: ws is an optional peer, loaded only at the connect", () => {
  it("loads no ws at its import, and no node: module", () => {
    const { packages } = reach("websocket.ts");
    expect(packages).not.toContain("ws");
    expect(packages.filter((name) => name.startsWith("node:"))).toEqual([]);
    expect(packages.filter((name) => !name.startsWith("node:"))).toEqual(["@mark1russell7/algebra/clock", "@mark1russell7/quantity"]);
  });

  it("does not load the fakes of its tests", () => {
    expect(reach("websocket.ts").files.filter((file) => file.includes("fake"))).toEqual([]);
  });

  it("is in the manifest, for the source and for npm", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as {
      exports: Record<string, string>;
      publishConfig: { exports: Record<string, { types: string; default: string }> };
    };
    expect(manifest.exports["./websocket"]).toBe("./src/websocket.ts");
    expect(manifest.publishConfig.exports["./websocket"]).toEqual({ types: "./build/websocket.d.ts", default: "./build/websocket.js" });
  });

  it("shares the backoff of the core with the rabbitmq entry, and the judge of a status line with the http-client entry", () => {
    expect(wsEntry.retryBackoff).toBe(rabbitEntry.retryBackoff);
    expect(wsEntry.retrySchedule).toBe(retrySchedule);
    expect(wsEntry.statusLineJudge).toBe(statusLineJudge);
  });
});

describe("the grpc entry: @grpc/grpc-js is an optional peer, loaded only at the connect", () => {
  it("loads no @grpc/grpc-js at its import, and no node: module", () => {
    const { packages } = reach("grpc.ts");
    expect(packages).not.toContain("@grpc/grpc-js");
    expect(packages.filter((name) => name.startsWith("node:"))).toEqual([]);
    expect(packages.filter((name) => !name.startsWith("node:"))).toEqual(["@mark1russell7/algebra/clock", "@mark1russell7/quantity"]);
  });

  it("does not load the fakes of its tests", () => {
    expect(reach("grpc.ts").files.filter((file) => file.includes("fake"))).toEqual([]);
  });

  it("is in the manifest, for the source and for npm", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as {
      exports: Record<string, string>;
      publishConfig: { exports: Record<string, { types: string; default: string }> };
    };
    expect(manifest.exports["./grpc"]).toBe("./src/grpc.ts");
    expect(manifest.publishConfig.exports["./grpc"]).toEqual({ types: "./build/grpc.d.ts", default: "./build/grpc.js" });
  });

  it("shares the wait for a ready client and the check of the retry knobs with the websocket entry", () => {
    expect(grpcEntry.readyWait).toBe(wsEntry.readyWait);
    expect(grpcEntry.retryProblems).toBe(wsEntry.retryProblems);
    expect(grpcEntry.STARTING_POLL).toBe(wsEntry.STARTING_POLL);
  });
});

describe("the http entry: Node only, on node:http and node:net", () => {
  it("loads no node: module other than node:http and node:net, and no package other than quantity", () => {
    const { packages } = reach("http.ts");
    expect(packages.filter((name) => name.startsWith("node:")).every((name) => name === "node:http" || name === "node:net")).toBe(true);
    expect(packages.filter((name) => !name.startsWith("node:"))).toEqual(["@mark1russell7/algebra/clock", "@mark1russell7/quantity", "@mark1russell7/quantity/time", "@mark1russell7/rational"]);
  });

  it("does not load the fakes of its tests", () => {
    expect(reach("http.ts").files.filter((file) => file.includes("fake"))).toEqual([]);
  });

  it("gives its functions, and the root does not give them", () => {
    expect(Object.keys(httpEntry).sort()).toEqual([
      "PROBE_KINDS",
      "endRecord",
      "handle",
      "httpTransport",
      "limitedResponse",
      "ndjson",
      "outcomeResponse",
      "pathOf",
      "probeHandler",
      "probeResponse",
      "probeServer",
      "sse",
      "writeOutcome",
    ]);
    for (const name of Object.keys(httpEntry)) expect(root, name).not.toHaveProperty(name);
  });
});

describe("the http-folder entry: the files of a folder for the edge, on node:fs, node:path and files", () => {
  it("loads node:fs/promises and node:path, and of the packages only files and what the transport loads", () => {
    expect(reach("http-folder.ts").packages).toEqual(["@mark1russell7/algebra/clock", "@mark1russell7/files", "@mark1russell7/quantity", "node:fs/promises", "node:path"]);
  });

  it("does not load the fakes of its tests", () => {
    expect(reach("http-folder.ts").files.filter((file) => file.includes("fake"))).toEqual([]);
  });

  it("is in the manifest, for the source and for npm", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as {
      exports: Record<string, string>;
      publishConfig: { exports: Record<string, { types: string; default: string }> };
    };
    expect(manifest.exports["./http-folder"]).toBe("./src/http-folder.ts");
    expect(manifest.publishConfig.exports["./http-folder"]).toEqual({ types: "./build/http-folder.d.ts", default: "./build/http-folder.js" });
  });

  it("gives its functions, and the root and the server edge do not give them", () => {
    expect(Object.keys(httpFolderEntry).sort()).toEqual(["FOLDER_CONTENT_SECURITY_POLICY", "UNKNOWN_CONTENT_TYPE", "WEB_CONTENT_TYPES", "contentTypeOf", "folderHandler"]);
    for (const name of Object.keys(httpFolderEntry)) {
      expect(root, name).not.toHaveProperty(name);
      expect(httpEntry, name).not.toHaveProperty(name);
    }
  });
});

describe("the browser entry: the ports of a service in a page", () => {
  it("loads no node: module and no package outside this repository, at its import and in each import() of its modules", () => {
    const { files, packages } = reach("browser.ts");
    expect(packages.filter((name) => name.startsWith("node:"))).toEqual([]);
    expect(reachAll("browser.ts")).toEqual([]);
    // the modules of its own folder load nothing later either
    for (const file of files.filter((each) => each.startsWith("browser"))) expect(readFileSync(join(here, file), "utf8"), file).not.toMatch(/\bimport\(/);
  });

  it("does not load the fakes of its tests", () => {
    expect(reach("browser.ts").files.filter((file) => file.includes("fake"))).toEqual([]);
  });

  it("gives its functions, and the root does not give them", () => {
    expect(Object.keys(browserEntry).sort()).toEqual([
      "BEACON_LIMIT",
      "beacon",
      "browserHttpClient",
      "browserHttpMeetings",
      "browserHttpProblems",
      "browserWs",
      "browserWsClient",
      "browserWsMeetings",
      "browserWsProblems",
      "fetchAgent",
      "pageProcess",
      "pageRuns",
    ]);
    for (const name of Object.keys(browserEntry)) expect(root, name).not.toHaveProperty(name);
  });

  it("is in the manifest, for the source and for npm", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as {
      exports: Record<string, string>;
      publishConfig: { exports: Record<string, { types: string; default: string }> };
    };
    expect(manifest.exports["./browser"]).toBe("./src/browser.ts");
    expect(manifest.publishConfig.exports["./browser"]).toEqual({ types: "./build/browser.d.ts", default: "./build/browser.js" });
  });
});

describe("the channel entry: a client in a browser can import it (collections C26)", () => {
  it("loads only the clock, the kernel of the loop core, the metrics of a pool and collections: no node: module and no zod", () => {
    // the ticker operates on the kernel of the loop core
    expect(reach("channel.ts")).toEqual({
      files: ["backoff.ts", "channel.ts", "clock.ts", "loop-kernel.ts", "loop-metrics.ts", "runner-metrics.ts", "scope.ts"],
      packages: ["@mark1russell7/algebra/clock", "@mark1russell7/collections"],
    });
    expect(reachAll("channel.ts")).toEqual([]);
  });

  it("gives the channels, and the root does not give them", () => {
    expect(Object.keys(channelEntry).sort()).toEqual([
      "Channel",
      "LateError",
      "PreemptedError",
      "buffered",
      "channel",
      "fanIn",
      "fanOut",
      "mapOrdered",
      "merge",
      "pipeline",
      "preemptivePool",
      "select",
      "ticker",
      "timeout",
      "turns",
      "unbuffered",
      "within",
      "workerPool",
    ]);
    for (const name of Object.keys(channelEntry)) expect(root, name).not.toHaveProperty(name);
  });

  it("writes nothing to the console", () => {
    expect(readFileSync(join(here, "channel.ts"), "utf8")).not.toMatch(/\bconsole\./);
  });

  it("is in the manifest, for the source and for npm", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as {
      exports: Record<string, string>;
      publishConfig: { exports: Record<string, { types: string; default: string }> };
    };
    expect(manifest.exports["./channel"]).toBe("./src/channel.ts");
    expect(manifest.publishConfig.exports["./channel"]).toEqual({ types: "./build/channel.d.ts", default: "./build/channel.js" });
  });
});

describe("the throttle entry: a page can import it", () => {
  it("loads only the clock: no node: module and no zod", () => {
    expect(reach("throttle.ts")).toEqual({ files: ["clock.ts", "throttle.ts"], packages: ["@mark1russell7/algebra/clock"] });
    expect(reachAll("throttle.ts")).toEqual([]);
  });

  it("gives the throttle, and the root does not give it", () => {
    expect(Object.keys(throttleEntry)).toEqual(["throttle"]);
    expect(root).not.toHaveProperty("throttle");
  });

  it("is in the manifest, for the source and for npm", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as {
      exports: Record<string, string>;
      publishConfig: { exports: Record<string, { types: string; default: string }> };
    };
    expect(manifest.exports["./throttle"]).toBe("./src/throttle.ts");
    expect(manifest.publishConfig.exports["./throttle"]).toEqual({ types: "./build/throttle.d.ts", default: "./build/throttle.js" });
  });
});

describe("the limiter entry: a client in a browser can import it (SYS-28)", () => {
  it("loads only the entry of the times of quantity, rational and the clock of the algebra: no node: module and no zod", () => {
    expect(reach("limiter.ts").packages).toEqual(["@mark1russell7/algebra/clock", "@mark1russell7/quantity/time", "@mark1russell7/rational"]);
    expect(reachAll("limiter.ts")).toEqual([]);
  });

  it("gives its functions, and the root gives them too", () => {
    expect(Object.keys(limiterEntry).sort()).toEqual([
      "IN_FLIGHT_MACHINE",
      "SLIDING_WINDOW_MACHINE",
      "TOKEN_BUCKET_MACHINE",
      "capacityOf",
      "decide",
      "freeAt",
      "idleSpan",
      "keyedLimiter",
      "keyedQuota",
      "limitRule",
      "limiterMachine",
      "limiterProblems",
      "limiterStateOf",
      "longestRetryAfter",
      "memoryQuotaStore",
      "memoryStore",
      "overCapacity",
      "quotaProblems",
      "quotaRule",
      "quotaStep",
      "releaseLease",
      "retryAfterSeconds",
      "takeQuotas",
      "unitsOf",
    ]);
    for (const name of Object.keys(limiterEntry)) expect(root, name).toHaveProperty(name);
  });

  it("is in the manifest, for the source and for npm", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as {
      exports: Record<string, string>;
      publishConfig: { exports: Record<string, { types: string; default: string }> };
    };
    expect(manifest.exports["./limiter"]).toBe("./src/limiter.ts");
    expect(manifest.publishConfig.exports["./limiter"]).toEqual({ types: "./build/limiter.d.ts", default: "./build/limiter.js" });
  });
});

describe("the graph entry: a page in a browser can import it", () => {
  it("loads no package at run time: no node: module and no zod", () => {
    expect(reach("graph.ts")).toEqual({ files: ["description.ts", "graph.ts"], packages: [] });
  });

  it("gives the converters, and the root gives them too", () => {
    expect(Object.keys(graphEntry).sort()).toEqual(["EDGE_KINDS", "GRAPH_FORMAT", "V1_NODE_TYPES", "descriptionOf", "edgesOf", "graphOf", "nodeId"]);
    for (const name of Object.keys(graphEntry)) expect(root[name as keyof typeof root], name).toBe(graphEntry[name as keyof typeof graphEntry]);
  });

  it("is in the manifest, for the source and for npm", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as {
      exports: Record<string, string>;
      publishConfig: { exports: Record<string, { types: string; default: string }> };
    };
    expect(manifest.exports["./graph"]).toBe("./src/graph.ts");
    expect(manifest.publishConfig.exports["./graph"]).toEqual({ types: "./build/graph.d.ts", default: "./build/graph.js" });
  });
});

describe("the graph runner entry and the node types entry (SYS-173)", () => {
  it("loads no node: module at run time, and names no type: a page can check a graph", () => {
    const { files, packages } = reach("graph-runner.ts");
    expect(packages.filter((name) => !name.startsWith(SCOPE))).toEqual([]);
    expect(files.filter((file) => file.startsWith("node-types") || file.includes("client") || file.startsWith("http"))).toEqual([]);
    expect(reachAll("graph-runner.ts")).toEqual([]);
    expect(Object.keys(graphRunnerEntry)).toEqual(expect.arrayContaining(["checkGraph", "checkRecords", "defineType", "planGraph", "runGraph", "slot", "typeRegistry"]));
  });

  it("loads no driver of a client: each driver loads when its client connects", () => {
    expect(reachAll("node-types.ts").filter((name) => !name.startsWith("node:"))).toEqual([]);
  });
});

describe("the live graph entry: the change of a graph that operates", () => {
  it("loads no node: module and no other package outside the scope, and the root gives none of its functions", () => {
    expect(reachAll("graph-live.ts")).toEqual([]);
    expect(Object.keys(graphLiveEntry).sort()).toEqual(["graphChange", "graphLayers", "graphProblems", "liveGraph"]);
    for (const name of Object.keys(graphLiveEntry)) expect(root, name).not.toHaveProperty(name);
  });

  it("is in the manifest, for the source and for npm", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as {
      exports: Record<string, string>;
      publishConfig: { exports: Record<string, { types: string; default: string }> };
    };
    for (const name of ["graph-runner", "node-types"]) {
      expect(manifest.exports[`./${name}`]).toBe(`./src/${name}.ts`);
      expect(manifest.publishConfig.exports[`./${name}`]).toEqual({ types: `./build/${name}.d.ts`, default: `./build/${name}.js` });
    }
    expect(manifest.exports["./graph-live"]).toBe("./src/graph-live.ts");
    expect(manifest.publishConfig.exports["./graph-live"]).toEqual({ types: "./build/graph-live.d.ts", default: "./build/graph-live.js" });
  });
});

describe("the rules entry: the drain rules as data, without kind and its Testcontainers (SYS-32)", () => {
  it("loads no module at run time: no Testcontainers, no node: module and no zod", () => {
    expect(reach("rules.ts")).toEqual({ files: ["rules.ts"], packages: [] });
    expect(reachAll("rules.ts")).toEqual([]);
  });

  it("gives the four drain rules and the rule of a VIP of BGP, and the root gives them too", () => {
    expect(Object.keys(rulesEntry).sort()).toEqual(["DRAIN_RULES", "O04", "O09", "O10", "O16", "O31"]);
    expect(rulesEntry.DRAIN_RULES).toEqual([rulesEntry.O04, rulesEntry.O09, rulesEntry.O10, rulesEntry.O16]);
    for (const name of Object.keys(rulesEntry)) expect(root[name as keyof typeof root], name).toBe(rulesEntry[name as keyof typeof rulesEntry]);
    // the identifiers of the drain rules come from the same data
    expect(root.DRAIN_RULE_IDS).toEqual(rulesEntry.DRAIN_RULES.map((rule) => rule.id));
  });

  it("is in the manifest, for the source and for npm", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as {
      exports: Record<string, string>;
      publishConfig: { exports: Record<string, { types: string; default: string }> };
    };
    expect(manifest.exports["./rules"]).toBe("./src/rules.ts");
    expect(manifest.publishConfig.exports["./rules"]).toEqual({ types: "./build/rules.d.ts", default: "./build/rules.js" });
  });
});

describe("the host entry: Node only, and its effects go through ports (SYS-36)", () => {
  it("loads only node: built-ins, quantity, the clock, the layers of collections, the atomic write of files and the escape of text, and no fakes of its tests", () => {
    const { files, packages } = reach("host.ts");
    expect(packages).toEqual(["@mark1russell7/algebra/clock", "@mark1russell7/collections/dag", "@mark1russell7/collections/graph", "@mark1russell7/files/atomic", "@mark1russell7/quantity", "@mark1russell7/text", "node:child_process", "node:fs/promises", "node:net", "node:os", "node:path"]);
    expect(files.filter((file) => file.includes("fake"))).toEqual([]);
  });

  it("gives its functions, and the root does not give them", () => {
    expect(Object.keys(hostEntry).sort()).toEqual([
      "DEFAULT_RESTART",
      "DEFAULT_VERDICT",
      "PROBE_BODY_LIMIT",
      "START_MARGIN_MS",
      "SUPERVISOR_NOTE",
      "acquireInstanceLock",
      "discoveryOf",
      "groupProblems",
      "inspectInstanceLock",
      "installService",
      "joinPath",
      "lockText",
      "nextReadyWindow",
      "nodeHostPorts",
      "parseDiscovery",
      "parseEnvFile",
      "parseLockOwner",
      "probeOnce",
      "probeProblems",
      "readDiscovery",
      "readyTimesPath",
      "removeDiscovery",
      "renderSystemdTimer",
      "renderSystemdUnit",
      "renderTaskXml",
      "rotatingLog",
      "sameProcess",
      "servicePaths",
      "serviceProblems",
      "serviceStatus",
      "startOrder",
      "startService",
      "stopService",
      "stopTree",
      "superviseGroup",
      "supervisorNote",
      "systemdArg",
      "uninstallService",
      "utf16le",
      "watchProblems",
      "watchTargets",
      "windowsArg",
      "writeDiscovery",
    ]);
    for (const name of Object.keys(hostEntry)) expect(root, name).not.toHaveProperty(name);
  });

  it("is in the manifest, for the source and for npm", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as {
      exports: Record<string, string>;
      publishConfig: { exports: Record<string, { types: string; default: string }> };
    };
    expect(manifest.exports["./host"]).toBe("./src/host.ts");
    expect(manifest.publishConfig.exports["./host"]).toEqual({ types: "./build/host.d.ts", default: "./build/host.js" });
  });
});

describe("the otel entry: the only entry that loads the API of OpenTelemetry, an optional peer (C11)", () => {
  it("loads only @opentelemetry/api, the context, name and span entries of otel-ts, the scope entry, and the metrics of the loops and the runner, and no node: module", () => {
    // the loop metrics take only the types of the loop core: the entry does not load the core
    // the metrics of an arbiter and of an admission take only the types of the entries /authority and /admission
    expect(reach("otel.ts")).toEqual({
      files: ["admission-metrics.ts", "authority-metrics.ts", "clock.ts", "diagnosis-telemetry.ts", "elected-telemetry.ts", "fallback-telemetry.ts", "graph-live-telemetry.ts", "graph-runner/telemetry.ts", "loop-metrics.ts", "otel.ts", "read-keep-telemetry.ts", "rollout-telemetry.ts", "runner-metrics.ts", "scope.ts", "thread-telemetry.ts", "verdict-telemetry.ts"],
      packages: ["@mark1russell7/algebra/clock", "@mark1russell7/otel-ts/context", "@mark1russell7/otel-ts/incoming-span", "@mark1russell7/otel-ts/semconv", "@mark1russell7/otel-ts/spans", "@mark1russell7/text", "@opentelemetry/api"],
    });
    // the context and span entries of otel-ts load only the API, not the SDKs of otel-ts
    expect(reachAll("otel.ts")).toEqual(["@opentelemetry/api"]);
  });

  it("gives the source of the trace ids, the call context, the scope functions, the loop metrics, the spans and the telemetry of an arbiter, and the root gives none of them", () => {
    expect(Object.keys(otelEntry).sort()).toEqual([
      "DECISION_BOUNDS",
      "DIAGNOSIS_BOUNDS",
      "DIAGNOSIS_PARK_BOUNDS",
      "FALLBACK_BOUNDS",
      "HTTP_DURATION_BOUNDS",
      "LOOP_BOUNDS",
      "NODE_STEP_BOUNDS",
      "POOL_BOUNDS",
      "READ_KEEP_BOUNDS",
      "SERVICE_METER",
      "SERVICE_TRACER",
      "THREAD_BOUNDS",
      "admissionMetrics",
      "authorityMetrics",
      "callContext",
      "currentScope",
      "diagnosisTelemetry",
      "electedMetrics",
      "errorTypeOf",
      "fallbackTelemetry",
      "graphRunnerTelemetry",
      "graphTelemetry",
      "loopErrorType",
      "loopMetrics",
      "readKeepTelemetry",
      "rolloutTelemetry",
      "runScope",
      "runnerInstruments",
      "scopeHeaders",
      "threadTelemetry",
      "traceIds",
      "traceOf",
      "tracedAdmission",
      "tracedAuthorityLog",
      "tracedCallContext",
      "tracedElected",
      "tracedRound",
      "verdictTelemetry",
    ]);
    for (const name of Object.keys(otelEntry)) expect(root, name).not.toHaveProperty(name);
  });

  it("is in the manifest, for the source and for npm", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as {
      exports: Record<string, string>;
      publishConfig: { exports: Record<string, { types: string; default: string }> };
    };
    expect(manifest.exports["./otel"]).toBe("./src/otel.ts");
    expect(manifest.publishConfig.exports["./otel"]).toEqual({ types: "./build/otel.d.ts", default: "./build/otel.js" });
  });
});

describe("the scope entry: a client in a browser can import it (SYS-134)", () => {
  it("loads only the clock of the algebra: no node: module, no zod and no API of OpenTelemetry", () => {
    expect(reach("scope.ts")).toEqual({ files: ["clock.ts", "scope.ts"], packages: ["@mark1russell7/algebra/clock"] });
    expect(reachAll("scope.ts")).toEqual([]);
  });

  it("gives the scopes, their keys and the header of the remaining time, and the root gives none of them", () => {
    expect(Object.keys(scopeEntry).sort()).toEqual([
      "DEADLINE",
      "SCOPE_RANK",
      "ScopeCloseError",
      "ScopeError",
      "TIMEOUT_HEADER",
      "bind",
      "readTimeout",
      "rootScope",
      "scopeKey",
      "timeoutHeaders",
    ]);
    for (const name of Object.keys(scopeEntry)) expect(root, name).not.toHaveProperty(name);
  });

  it("is in the manifest, for the source and for npm", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as {
      exports: Record<string, string>;
      publishConfig: { exports: Record<string, { types: string; default: string }> };
    };
    expect(manifest.exports["./scope"]).toBe("./src/scope.ts");
    expect(manifest.publishConfig.exports["./scope"]).toEqual({ types: "./build/scope.d.ts", default: "./build/scope.js" });
  });
});

describe("the loop entry: a client in a browser can import it (SYS-138)", () => {
  it("loads only quantity and the clock of the algebra: no node: module, no zod and no API of OpenTelemetry", () => {
    expect(reach("loop.ts").packages).toEqual(["@mark1russell7/algebra/clock", "@mark1russell7/quantity"]);
    expect(reachAll("loop.ts")).toEqual([]);
  });

  it("gives the core, its schedule and its three settings, and the root gives only the machine document", () => {
    expect(Object.keys(loopEntry).sort()).toEqual(["LOOP_MACHINE", "loop", "pollSchedule", "scheduleProblems", "streamSchedule", "workerSchedule"]);
    expect(root.LOOP_MACHINE).toBe(loopEntry.LOOP_MACHINE);
    for (const name of Object.keys(loopEntry)) if (name !== "LOOP_MACHINE") expect(root, name).not.toHaveProperty(name);
  });

  it("is in the manifest, for the source and for npm", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as {
      exports: Record<string, string>;
      publishConfig: { exports: Record<string, { types: string; default: string }> };
    };
    expect(manifest.exports["./loop"]).toBe("./src/loop.ts");
    expect(manifest.publishConfig.exports["./loop"]).toEqual({ types: "./build/loop.d.ts", default: "./build/loop.js" });
  });
});

describe("the schedule entry: the cron schedules are apart from the loop entry (SYS-177)", () => {
  it("loads only the clock and the cron parser of the algebra: a loop with a period does not load the parser", () => {
    expect(reach("schedule.ts")).toEqual({ files: ["schedule.ts"], packages: ["@mark1russell7/algebra/clock", "@mark1russell7/algebra/cron"] });
    expect(reachAll("schedule.ts")).toEqual([]);
  });

  it("gives the calendar, the schedule and the checks of a cron time, and it is in the manifest", () => {
    expect(Object.keys(scheduleEntry).sort()).toEqual(["cronCalendar", "cronProblems", "cronSchedule"]);
    for (const name of Object.keys(scheduleEntry)) expect(root, name).not.toHaveProperty(name);
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as { exports: Record<string, string>; publishConfig: { exports: Record<string, unknown> } };
    expect(manifest.exports["./schedule"]).toBe("./src/schedule.ts");
    expect(manifest.publishConfig.exports["./schedule"]).toEqual({ types: "./build/schedule.d.ts", default: "./build/schedule.js" });
  });
});

describe("the diagnosis entry: a client in a browser can import it (SYS-139)", () => {
  it("loads only quantity, the clock of the algebra and the kernel of the loop core", () => {
    expect(reach("diagnosis.ts")).toEqual({ files: ["backoff.ts", "clock.ts", "diagnosis.ts", "error-code.ts", "loop-kernel.ts", "scope.ts"], packages: ["@mark1russell7/algebra/clock", "@mark1russell7/quantity"] });
    expect(reachAll("diagnosis.ts")).toEqual([]);
  });

  it("gives the runner, the null port, the checks and the conformance cases, and the root gives none of them", () => {
    expect(Object.keys(diagnosisEntry).sort()).toEqual(["diagnosed", "diagnosis", "nullPort", "portCases", "portProblems", "verdictProblem"]);
    for (const name of Object.keys(diagnosisEntry)) expect(root, name).not.toHaveProperty(name);
  });

  it("is in the manifest, for the source and for npm", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as {
      exports: Record<string, string>;
      publishConfig: { exports: Record<string, { types: string; default: string }> };
    };
    expect(manifest.exports["./diagnosis"]).toBe("./src/diagnosis.ts");
    expect(manifest.publishConfig.exports["./diagnosis"]).toEqual({ types: "./build/diagnosis.d.ts", default: "./build/diagnosis.js" });
  });
});

describe("the fallback entry: a client in a browser can import it", () => {
  it("loads only quantity and the clock of the algebra, and the root gives none of its names", () => {
    expect(reach("fallback.ts")).toEqual({ files: ["clock.ts", "fallback.ts"], packages: ["@mark1russell7/algebra/clock", "@mark1russell7/quantity"] });
    expect(Object.keys(fallbackEntry).sort()).toEqual(["FALLBACK_MACHINE", "fallback"]);
    for (const name of Object.keys(fallbackEntry)) expect(root, name).not.toHaveProperty(name);
  });

  it("is in the manifest, for the source and for npm", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as { exports: Record<string, string>; publishConfig: { exports: Record<string, { types: string; default: string }> } };
    expect(manifest.exports["./fallback"]).toBe("./src/fallback.ts");
    expect(manifest.publishConfig.exports["./fallback"]).toEqual({ types: "./build/fallback.d.ts", default: "./build/fallback.js" });
  });
});

describe("the authority entry: a client in a browser can import it", () => {
  it("loads only the clock of the algebra: no node: module, no zod, no SQLite and no API of OpenTelemetry", () => {
    expect(reach("authority.ts")).toEqual({ files: ["authority-machines.ts", "authority.ts"], packages: ["@mark1russell7/algebra/clock"] });
    expect(reachAll("authority.ts")).toEqual([]);
  });

  it("gives the record, its checks, the log port and the processes of an arbiter, and the root gives none of them", () => {
    expect(Object.keys(authorityEntry).sort()).toEqual([
      "ARBITER_KINDS",
      "AUTHORITY_BOX_MACHINE",
      "AUTHORITY_HOLDER_MACHINE",
      "AUTHORITY_MACHINES",
      "AUTHORITY_VOTER_MACHINE",
      "AUTHORITY_WRITER_MACHINE",
      "BOX_STATES",
      "SILENT_AFTER",
      "arbiterOf",
      "defaultArbiter",
      "domainOf",
      "grantInbox",
      "leaseProblems",
      "liveEvents",
      "memoryLog",
      "needsAgreement",
      "openAuthority",
      "overflowOf",
      "processesOf",
      "splitterOf",
      "totalOf",
      "walkLeases",
      "writerInstance",
    ]);
    for (const name of Object.keys(authorityEntry)) expect(root, name).not.toHaveProperty(name);
  });

  it("is in the manifest, for the source and for npm", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as {
      exports: Record<string, string>;
      publishConfig: { exports: Record<string, { types: string; default: string }> };
    };
    expect(manifest.exports["./authority"]).toBe("./src/authority.ts");
    expect(manifest.publishConfig.exports["./authority"]).toEqual({ types: "./build/authority.d.ts", default: "./build/authority.js" });
  });
});

describe("the authority-sqlite entry: the log of an arbiter in a file, with sqlite as an optional peer", () => {
  it("loads only the portable part of sqlite and optional: no node: module, no zod and no API of OpenTelemetry", () => {
    expect(reach("authority-sqlite.ts")).toEqual({
      files: ["authority-sqlite.ts"],
      packages: ["@mark1russell7/optional", "@mark1russell7/optional/read", "@mark1russell7/sqlite/portable"],
    });
    expect(reachAll("authority-sqlite.ts")).toEqual([]);
  });

  it("gives the log, the parse of an event and the error, and the root gives none of them", () => {
    expect(Object.keys(authoritySqliteEntry).sort()).toEqual(["AuthorityLogError", "parseAuthorityEvent", "sqliteAuthorityLog"]);
    for (const name of Object.keys(authoritySqliteEntry)) expect(root, name).not.toHaveProperty(name);
  });

  it("is in the manifest, for the source and for npm, and sqlite is an optional peer", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as {
      exports: Record<string, string>;
      publishConfig: { exports: Record<string, unknown> };
      dependencies: Record<string, string>;
      peerDependenciesMeta: Record<string, unknown>;
    };
    expect(manifest.exports["./authority-sqlite"]).toBe("./src/authority-sqlite.ts");
    expect(manifest.publishConfig.exports["./authority-sqlite"]).toEqual({ types: "./build/authority-sqlite.d.ts", default: "./build/authority-sqlite.js" });
    expect(manifest.dependencies).not.toHaveProperty("@mark1russell7/sqlite");
    expect(manifest.peerDependenciesMeta["@mark1russell7/sqlite"]).toEqual({ optional: true });
  });
});

describe("the elected entry: an arbiter that three or more voters keep", () => {
  it("loads only the authority entry and the clock of the algebra", () => {
    expect(reach("elected.ts")).toEqual({ files: ["authority-machines.ts", "authority.ts", "claim-holder.ts", "elected.ts", "voter.ts"], packages: ["@mark1russell7/algebra/clock"] });
    expect(reachAll("elected.ts")).toEqual([]);
  });

  it("gives the arbiter, the voter and the owner of claims, and the root gives none of them", () => {
    expect(Object.keys(electedEntry).sort()).toEqual(["VOTER_ROLES", "claimHolder", "memoryDisk", "openElected", "openVoter"]);
    for (const name of Object.keys(electedEntry)) expect(root, name).not.toHaveProperty(name);
  });

  it("is in the manifest, for the source and for npm", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as { exports: Record<string, string>; publishConfig: { exports: Record<string, unknown> } };
    expect(manifest.exports["./elected"]).toBe("./src/elected.ts");
    expect(manifest.publishConfig.exports["./elected"]).toEqual({ types: "./build/elected.d.ts", default: "./build/elected.js" });
  });
});

describe("the elected-sqlite entry: the disk of a voter in a file, with sqlite as an optional peer", () => {
  it("loads only the portable part of sqlite and optional: no node: module, no zod and no API of OpenTelemetry", () => {
    expect(reach("elected-sqlite.ts")).toEqual({
      files: ["elected-sqlite.ts"],
      packages: ["@mark1russell7/optional", "@mark1russell7/optional/read", "@mark1russell7/sqlite/portable"],
    });
    expect(reachAll("elected-sqlite.ts")).toEqual([]);
  });

  it("gives the first disk, the later opens and the error, in the source and for npm, and the root gives none of them", () => {
    expect(Object.keys(electedSqliteEntry).sort()).toEqual(["VoterDiskError", "createVoterDisk", "openVoterDisk"]);
    for (const name of Object.keys(electedSqliteEntry)) expect(root, name).not.toHaveProperty(name);
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as { exports: Record<string, string>; publishConfig: { exports: Record<string, unknown> } };
    expect(manifest.exports["./elected-sqlite"]).toBe("./src/elected-sqlite.ts");
    expect(manifest.publishConfig.exports["./elected-sqlite"]).toEqual({ types: "./build/elected-sqlite.d.ts", default: "./build/elected-sqlite.js" });
  });
});

describe("the admission entry: a client in a browser can import it", () => {
  it("loads only the clock of the algebra: no node: module, no zod, no part of the arbiter and no API of OpenTelemetry", () => {
    expect(reach("admission.ts")).toEqual({ files: ["admission.ts", "clock.ts"], packages: ["@mark1russell7/algebra/clock"] });
    expect(reachAll("admission.ts")).toEqual([]);
  });

  it("gives the admission and its two helpers, and the root gives none of them", () => {
    expect(Object.keys(admissionEntry).sort()).toEqual(["openAdmission", "runAdmitted", "wholeCost"]);
    for (const name of Object.keys(admissionEntry)) expect(root, name).not.toHaveProperty(name);
  });

  it("is in the manifest, for the source and for npm", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as {
      exports: Record<string, string>;
      publishConfig: { exports: Record<string, { types: string; default: string }> };
    };
    expect(manifest.exports["./admission"]).toBe("./src/admission.ts");
    expect(manifest.publishConfig.exports["./admission"]).toEqual({ types: "./build/admission.d.ts", default: "./build/admission.js" });
  });
});

describe("the removal entry and the canary entry: a client in a browser can import them", () => {
  it("load no node: module, no zod and no API of OpenTelemetry", () => {
    expect(reach("removal.ts")).toEqual({ files: ["clock.ts", "removal.ts"], packages: ["@mark1russell7/algebra/clock", "@mark1russell7/quantity"] });
    expect(reach("canary.ts").packages).toEqual(["@mark1russell7/algebra/clock", "@mark1russell7/quantity", "@mark1russell7/rigor-statistics"]);
    expect(reachAll("removal.ts")).toEqual([]);
    expect(reachAll("rollout.ts")).toEqual([]);
  });

  it("give the guard and the canary, and the root gives none of them", () => {
    expect(Object.keys(removalEntry).sort()).toEqual(["REMOVAL_MACHINE", "removalGuard"]);
    expect(Object.keys(canaryEntry).sort()).toEqual(["CANARY_MACHINE", "canary", "canaryProblems", "runCanary"]);
    expect(Object.keys(rolloutEntry).sort()).toEqual(["ROLLOUT_FORMAT", "ROLLOUT_UNDOS", "rolloutProblems", "rolloutState", "runRollout"]);
    for (const name of [...Object.keys(removalEntry), ...Object.keys(canaryEntry), ...Object.keys(rolloutEntry)]) expect(root, name).not.toHaveProperty(name);
  });

  it("are in the manifest, for the source and for npm", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as {
      exports: Record<string, string>;
      publishConfig: { exports: Record<string, { types: string; default: string }> };
    };
    for (const entry of ["removal", "canary", "rollout"]) {
      expect(manifest.exports[`./${entry}`]).toBe(`./src/${entry}.ts`);
      expect(manifest.publishConfig.exports[`./${entry}`]).toEqual({ types: `./build/${entry}.d.ts`, default: `./build/${entry}.js` });
    }
  });
});

describe("the root entry: free of node: modules", () => {
  it("loads no node: module", () => {
    expect(reach("index.ts").packages.filter((name) => name.startsWith("node:"))).toEqual([]);
  });

  it("gives the worker loop and the queue drain, which load only quantity (SYS-14)", () => {
    for (const name of ["workerLoop", "queueDrain", "redeliverOnce"]) expect(root, name).toHaveProperty(name);
    for (const entry of ["worker.ts", "queue.ts"]) expect(reach(entry).packages, entry).toEqual(["@mark1russell7/algebra/clock", "@mark1russell7/quantity"]);
  });
});

describe("the thread entry: Node only, one worker thread with typed jobs", () => {
  it("loads only node:worker_threads and the text of an error: no API of OpenTelemetry", () => {
    expect(reach("thread.ts")).toEqual({ files: ["thread.ts"], packages: ["@mark1russell7/text", "node:worker_threads"] });
    expect(reachAll("thread.ts")).toEqual(["node:worker_threads"]);
  });

  it("gives its functions, and the root does not give them", () => {
    expect(Object.keys(threadEntry).sort()).toEqual(["JOB_LIMIT_MS", "JobThread", "MOST_FAILS", "REST_MS", "ThreadUnavailableError", "errorOfRecord", "errorRecord", "serveThread", "threadLog"]);
    for (const name of Object.keys(threadEntry)) expect(root, name).not.toHaveProperty(name);
  });

  it("is in the manifest, for the source and for npm", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as {
      exports: Record<string, string>;
      publishConfig: { exports: Record<string, { types: string; default: string }> };
    };
    expect(manifest.exports["./thread"]).toBe("./src/thread.ts");
    expect(manifest.publishConfig.exports["./thread"]).toEqual({ types: "./build/thread.d.ts", default: "./build/thread.js" });
  });
});

describe("the read-keep entry: a client in a browser can import it", () => {
  it("loads only the clock: no node: module and no API of OpenTelemetry", () => {
    expect(reach("read-keep.ts")).toEqual({ files: ["clock.ts", "read-keep.ts"], packages: ["@mark1russell7/algebra/clock"] });
    expect(reachAll("read-keep.ts")).toEqual([]);
  });

  it("gives its function, and the root does not give it", () => {
    expect(Object.keys(readKeepEntry)).toEqual(["readKeep"]);
    expect(root).not.toHaveProperty("readKeep");
  });

  it("is in the build and in the manifest, for the source and for npm", () => {
    expect(readFileSync(join(here, "..", "tsdown.config.ts"), "utf8")).toContain('"src/read-keep.ts"');
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as { exports: Record<string, string>; publishConfig: { exports: Record<string, unknown> } };
    expect(manifest.exports["./read-keep"]).toBe("./src/read-keep.ts");
    expect(manifest.publishConfig.exports["./read-keep"]).toEqual({ types: "./build/read-keep.d.ts", default: "./build/read-keep.js" });
  });
});

describe("the liveness entry: Node only, a check that ends a process that hangs", () => {
  it("loads only three node: modules beside the heartbeat and the loop core: no API of OpenTelemetry", () => {
    expect(reachAll("liveness.ts")).toEqual(["node:fs", "node:os", "node:worker_threads"]);
  });

  it("has a worker that loads the probe, the heartbeat and the clock, and not the loop core", () => {
    const { files, packages } = reach("liveness/worker.ts");
    expect(files).toEqual(["backoff.ts", "clock.ts", "heartbeat.ts", "liveness/probe.ts", "liveness/worker.ts", "loop-kernel.ts", "scope.ts"]);
    expect(packages).toEqual(["@mark1russell7/algebra/clock", "node:fs", "node:os", "node:worker_threads"]);
    // no import names the worker, thus the build has it as an entry of its own
    expect(readFileSync(join(here, "..", "tsdown.config.ts"), "utf8")).toContain('"src/liveness/worker.ts"');
  });

  it("has a worker for the rounds that loads no other package", () => {
    expect(reach("liveness/round.ts").packages.filter((name) => !name.startsWith("node:") && name !== "@mark1russell7/algebra/clock")).toEqual([]);
    expect(readFileSync(join(here, "..", "tsdown.config.ts"), "utf8")).toContain('"src/liveness/round.ts"');
  });

  it("has a log file entry that loads only node:fs and node:util", () => {
    expect(reachAll("file-log.ts")).toEqual(["node:fs", "node:util"]);
    expect(readFileSync(join(here, "..", "tsdown.config.ts"), "utf8")).toContain('"src/file-log.ts"');
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as { exports: Record<string, string>; publishConfig: { exports: Record<string, unknown> } };
    expect(manifest.exports["./file-log"]).toBe("./src/file-log.ts");
    expect(manifest.publishConfig.exports["./file-log"]).toEqual({ types: "./build/file-log.d.ts", default: "./build/file-log.js" });
  });

  it("has a day log entry that loads only node:fs and node:path", () => {
    expect(reach("day-log.ts")).toEqual({ files: ["day-log.ts"], packages: ["@mark1russell7/algebra/clock", "node:fs", "node:path"] });
    expect(reachAll("day-log.ts")).toEqual(["node:fs", "node:path"]);
    expect(readFileSync(join(here, "..", "tsdown.config.ts"), "utf8")).toContain('"src/day-log.ts"');
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as { exports: Record<string, string>; publishConfig: { exports: Record<string, unknown> } };
    expect(manifest.exports["./day-log"]).toBe("./src/day-log.ts");
    expect(manifest.publishConfig.exports["./day-log"]).toEqual({ types: "./build/day-log.d.ts", default: "./build/day-log.js" });
  });

  it("gives its functions, and the root does not give them", () => {
    expect(Object.keys(livenessEntry).sort()).toEqual([
      "HEARTBEAT_LINE_MS",
      "LIVENESS_RULES",
      "ROUND_LIMIT_MS",
      "STATE_WRITE_MS",
      "durationWords",
      "endFileOf",
      "heartbeatLine",
      "livenessDetectionMs",
      "livenessUrl",
      "pingLiveness",
      "readLastEnd",
      "roundLine",
      "startLine",
      "startLiveness",
      "startProbe",
      "watchRounds",
      "writeLastEnd",
    ]);
    for (const name of Object.keys(livenessEntry)) expect(root, name).not.toHaveProperty(name);
  });

  it("is in the manifest, for the source and for npm", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as {
      exports: Record<string, string>;
      publishConfig: { exports: Record<string, { types: string; default: string }> };
    };
    expect(manifest.exports["./liveness"]).toBe("./src/liveness.ts");
    expect(manifest.publishConfig.exports["./liveness"]).toEqual({ types: "./build/liveness.d.ts", default: "./build/liveness.js" });
  });
});
