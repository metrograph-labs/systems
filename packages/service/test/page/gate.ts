// The laws of a service in a real page (SYS-135). A page runs a service with a loop of requests each 50 ms, one
// WebSocket, one long request and three resources. A Node server records each event. The gate closes the page in
// three ways, in each browser, and then it examines the record:
//   1. After the close, no request of the loop comes to the server.
//   2. The WebSocket sends one close frame, and the long request aborts.
//   3. Each resource closes one time, in the reverse order of its open.
//   4. After a return to the page, the new run has a new id, and no old resource closes again.
//   5. A request with a deadline sends `timeout-ms`, and its fetch aborts at the deadline.
//   6. The page gets the event of the way that closes it (ways.ts), and the event of its return.
//   7. Each way that the browser has operated.
// A browser holds a WebSocket and a request open in its own time, thus the gate is timing-sensitive: it runs in CI.
//
// usage: PW_DIR=<a directory with playwright in its node_modules> node gate.ts [chromium] [webkit]
//        BROWSER_PATH=<file> starts that Chromium in place of the one of Playwright.
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import type { IncomingMessage, Server } from "node:http";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "tsdown";
import type { PageMove, Way } from "./ways.ts";
import { CLOSE, KEEP, LEAVE, WAYS } from "./ways.ts";

/** These types are the part of Playwright that the gate uses. The job installs its own Playwright, with WebKit, and the browser gate of Vitest has the one of the lockfile. */
interface Page {
  goto(url: string): Promise<unknown>;
  goBack(options: { waitUntil: "commit" }): Promise<unknown>;
  evaluate(source: string): Promise<unknown>;
  waitForEvent(event: "popup"): Promise<Page>;
  close(options?: { runBeforeUnload?: boolean }): Promise<void>;
  on(event: "pageerror", listener: (error: { readonly message: string }) => void): void;
}
interface Context {
  newPage(): Promise<Page>;
  close(): Promise<void>;
}
interface Browser {
  newContext(): Promise<Context>;
  close(): Promise<void>;
}
interface BrowserType {
  launch(options: { args?: string[]; ignoreDefaultArgs?: string[]; executablePath?: string; channel?: string }): Promise<Browser>;
}

/** These types are the part of ws that the gate uses. The package has no types of ws. */
interface FeedSocket {
  on(event: "close", listener: (code: number) => void): void;
  terminate(): void;
}
interface FeedServer {
  readonly clients: ReadonlySet<FeedSocket>;
  on(event: "connection", listener: (socket: FeedSocket, req: IncomingMessage) => void): void;
  close(): void;
}

/** This type is one event of a run, as the server saw it. */
interface Seen {
  readonly at: number;
  readonly what: "tick" | "long" | "long-aborted" | "late" | "late-aborted" | "open" | "close" | "closed" | "ready" | "moved";
  readonly detail: string;
}

const wait = (time: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, time));
const here = path.dirname(fileURLToPath(import.meta.url));
const pwDir = process.env["PW_DIR"];
if (pwDir === undefined) throw new Error("usage: PW_DIR=<dir> node gate.ts [chromium] [webkit]");
const playwright = createRequire(path.join(pwDir, "index.js"))("playwright") as Record<string, BrowserType>;
const names = process.argv.length > 2 ? process.argv.slice(2) : ["chromium", "webkit"];

const out = await mkdtemp(path.join(tmpdir(), "service-page-"));
await build({
  cwd: path.join(here, "..", ".."),
  config: false,
  entry: { page: path.join(here, "page.ts") },
  outDir: out,
  format: "esm",
  platform: "browser",
  target: "es2022",
  dts: false,
  clean: false,
  logLevel: "warn",
  deps: { alwaysBundle: [/^@mark1russell7\//] },
});
const files = new Map<string, Buffer>();
for (const file of await readdir(out)) files.set(`/${file}`, await readFile(path.join(out, file)));
const entry = [...files.keys()].find((file) => /^\/page\.m?js$/.test(file));
if (entry === undefined) throw new Error(`the bundle has no page: ${[...files.keys()].join(", ")}`);

const runs = new Map<string, Seen[]>();
const see = (run: string, what: Seen["what"], detail = ""): void => {
  const seen = runs.get(run) ?? [];
  seen.push({ at: performance.now(), what, detail });
  runs.set(run, seen);
};
const bodyOf = async (req: IncomingMessage): Promise<string> => {
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(part as Buffer);
  return Buffer.concat(parts).toString("utf8");
};

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const run = url.searchParams.get("run") ?? "";
  const file = files.get(url.pathname);
  if (file !== undefined) return void res.writeHead(200, { "content-type": "text/javascript" }).end(file);
  switch (url.pathname) {
    case "/page":
    case "/other":
      return void res
        .writeHead(200, { "content-type": "text/html" })
        .end(`<!doctype html><title>${url.pathname}</title>${url.pathname === "/page" ? `<script type="module" src="${entry}"></script>` : ""}`);
    case "/health":
      return void res.end("ok");
    case "/tick":
      see(run, "tick");
      return void res.end("ok");
    case "/long":
    case "/late": {
      // the two get no response: the page ends them
      const what = url.pathname === "/long" ? "long" : "late";
      see(run, what, String(req.headers["timeout-ms"] ?? ""));
      return void res.on("close", () => see(run, `${what}-aborted`));
    }
    case "/closed":
    case "/moved":
    case "/ready":
      return void bodyOf(req).then((body) => {
        see(run, url.pathname.slice(1) as "closed" | "moved" | "ready", body);
        res.end("ok");
      });
    default:
      return void res.writeHead(404).end();
  }
});
const { WebSocketServer } = createRequire(import.meta.url)("ws") as { WebSocketServer: new (options: { server: Server; path: string }) => FeedServer };
const sockets = new WebSocketServer({ server, path: "/feed" });
sockets.on("connection", (socket, req) => {
  const run = new URL(req.url ?? "/", "http://localhost").searchParams.get("run") ?? "";
  see(run, "open");
  socket.on("close", (code) => see(run, "close", String(code)));
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const eventsOf = (run: string, what: Seen["what"]): Seen[] => (runs.get(run) ?? []).filter((seen) => seen.what === what);
/** This function waits for a run that is ready and is not in `known`, and gives its id. */
const readyRun = async (known: ReadonlySet<string>): Promise<string> => {
  for (const end = performance.now() + 20_000; performance.now() < end; await wait(50))
    for (const run of runs.keys()) if (!known.has(run) && eventsOf(run, "ready").length > 0) return run;
  throw new Error(`no new run in 20 s: ${JSON.stringify([...runs])}`);
};

const failures: string[] = [];
const law = (label: string, number: number, passes: boolean, facts: unknown): void => {
  process.stdout.write(`${passes ? "ok  " : "FAIL"} ${label}: law ${number} ${JSON.stringify(facts)}\n`);
  if (!passes) failures.push(`${label}: law ${number}`);
};
/** A request that left before the close can arrive this much later, in milliseconds. A live loop sends many more in the wait of the gate. */
const ON_THE_WAY = 250;

/** This function examines the laws 1, 2, 3 and 5 on the record of one run, after its page closed at `at`. */
const examine = (label: string, run: string, at: number): void => {
  const ticks = eventsOf(run, "tick");
  law(label, 1, ticks.length >= 3 && ticks.every((tick) => tick.at < at + ON_THE_WAY), { ticks: ticks.length, last: Math.round((ticks.at(-1)?.at ?? 0) - at) });
  const facts = { opens: eventsOf(run, "open").length, closes: eventsOf(run, "close").map((each) => each.detail), aborts: eventsOf(run, "long-aborted").length };
  law(label, 2, facts.opens === 1 && facts.closes.join() === "1000" && facts.aborts === 1, facts);
  const closed = eventsOf(run, "closed").map((each) => each.detail);
  law(label, 3, [...closed].sort().join() === "1c,2b,3a", { closed });
  const [late] = eventsOf(run, "late");
  const [ended] = eventsOf(run, "late-aborted");
  const outcome = JSON.parse(eventsOf(run, "ready")[0]?.detail ?? "{}") as { outcome?: string; error?: string };
  const took = ended === undefined || late === undefined ? null : Math.round(ended.at - late.at);
  const sent = Number(late?.detail);
  law(label, 5, sent > 0 && sent <= 300 && took !== null && took < 2000 && outcome.outcome === "indeterminate" && String(outcome.error).includes("deadline"), {
    "timeout-ms": sent,
    took,
    ...outcome,
  });
};

/** These runs already had their turn. The record has the runs of each browser, thus one set serves all of them. */
const known = new Set<string>();
/** The gate left the page of these runs. */
const left = new Set<string>();

/**
 * These browsers keep a page in the back/forward cache after a navigation. The WebKit of Playwright does not (2026-12-28).
 * Laws 4 and 6 fail when a browser changes this, and then this list changes.
 */
const KEEPS: ReadonlySet<string> = new Set(["chromium"]);

/** This function examines law 6: the events that the page of a run got, in their order. */
const moved = (label: string, run: string, moves: readonly PageMove[]): void => {
  const seen = eventsOf(run, "moved").map((each) => each.detail);
  law(label, 6, seen.join() === moves.map((move) => JSON.stringify(move)).join(), { seen });
};

/** This function closes the page of one browser in each way, and examines each record. */
const operate = async (name: string, browser: Browser): Promise<void> => {
  // `browser.newPage()` gives a page that owns its context. Its `close()` then ends the context and ignores `runBeforeUnload`,
  // thus the page gets no `pagehide`.
  const context = await browser.newContext();
  const next = async (): Promise<string> => {
    const run = await readyRun(known);
    known.add(run);
    return run;
  };
  const watch = (page: Page): void =>
    page.on("pageerror", ({ message }) => {
      // WebKit reports each request that a page aborts at its end with these words, and it is not an error of the page
      const aborted = /[?&]run=([\w-]+).* due to access control checks\.$/.exec(message)?.[1];
      if (aborted === undefined || !left.has(aborted)) law(name, 0, false, { "an error of the page": message });
    });
  const open = async (): Promise<Page> => {
    const page = await context.newPage();
    watch(page);
    await page.goto(`${origin}/page`);
    return page;
  };
  /** This function opens the page from another page. It gives the page, and the function that closes it from there. */
  const openChild = async (): Promise<{ readonly child: Page; readonly close: () => Promise<unknown> }> => {
    const opener = await context.newPage();
    await opener.goto(`${origin}/other`);
    const [child] = await Promise.all([opener.waitForEvent("popup"), opener.evaluate('window.child = window.open("/page"); undefined')]);
    watch(child);
    return { child, close: () => opener.evaluate("window.child.close()") };
  };
  const operated = new Set<Way>();
  const leave = async (way: Way, run: string, act: () => Promise<unknown>, when = ""): Promise<void> => {
    const at = performance.now();
    left.add(run);
    await act();
    await wait(1500);
    examine(`${name}, ${way.name}${when}`, run, at);
    moved(`${name}, ${way.name}${when}`, run, [way.closes]);
    operated.add(way);
  };

  const navigation = KEEPS.has(name) ? KEEP : LEAVE;
  const page = await open();
  const first = await next();
  await leave(navigation, first, () => page.goto(`${origin}/other`));
  // the page comes from the back/forward cache, or from a new load when the browser did not keep it
  await page.goBack({ waitUntil: "commit" });
  const second = await next();
  await wait(500);
  const old = eventsOf(first, "closed").length;
  // a count above 1 tells that the same page started a second run
  const { count } = JSON.parse(eventsOf(second, "ready")[0]!.detail) as { count: number };
  const back = count > 1;
  law(`${name}, a return`, 4, second !== first && old === 3 && eventsOf(second, "closed").length === 0 && back === (navigation.returns !== null), { old, "from the cache": back });
  moved(`${name}, a return`, first, navigation.returns === null ? [navigation.closes] : [navigation.closes, navigation.returns]);
  await leave(navigation, second, () => page.goto(`${origin}/other`), ", after the return");
  await page.close();

  // a browser that keeps pages does not keep a page that its opener holds, thus this navigation ends the page
  if (navigation !== LEAVE) {
    const { child } = await openChild();
    await leave(LEAVE, await next(), () => child.goto(`${origin}/other`));
    await child.close();
  }

  // WebKit does nothing at a `close()` with `runBeforeUnload`: its page operates after it. Thus the opener closes that page.
  let close: () => Promise<unknown>;
  if (name === "webkit") ({ close } = await openChild());
  else {
    const closing = await open();
    close = () => closing.close({ runBeforeUnload: true });
  }
  await leave(CLOSE, await next(), close);
  const ways = WAYS.filter((way) => way !== KEEP || KEEPS.has(name));
  law(name, 7, ways.every((way) => operated.has(way)), { ways: [...operated].map((way) => way.name) });
  await context.close();
};

try {
  for (const name of names) {
    const type = playwright[name];
    if (type === undefined) throw new Error(`Playwright has no browser ${name}`);
    const file = process.env["BROWSER_PATH"];
    // Playwright turns the back/forward cache off by default. The channel is the full Chromium and not its headless shell, thus the gate has the Chromium of a person.
    const chromium = { args: ["--disable-gpu"], ignoreDefaultArgs: ["--disable-back-forward-cache"], ...(file === undefined ? { channel: "chromium" } : { executablePath: file }) };
    const browser = await type.launch(name === "chromium" ? chromium : {});
    try {
      await operate(name, browser);
    } finally {
      await browser.close();
    }
  }
} finally {
  for (const socket of sockets.clients) socket.terminate();
  sockets.close();
  server.closeAllConnections();
  server.close();
  await rm(out, { recursive: true, force: true });
}
if (failures.length > 0) {
  process.stderr.write(`${failures.length} laws failed:\n${failures.join("\n")}\n`);
  process.exitCode = 1;
}
