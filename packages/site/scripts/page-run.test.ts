// The service of the page `lab/page` in a real browser. A Node server gives the page, the file that the service reads, and an OTLP
// collector. The test closes the page in the three ways of the page gate of the service package, and then it reads what
// the server got. In CI the browser is the Chrome of the runner. BROWSER_PATH=<file> starts a different Chromium.
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { build, type Rolldown } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CLOSE, KEEP, LEAVE, type Way } from "../../service/test/page/ways.ts";
import { LAST_RUN, type PageRunFacts } from "../src/page-run/run.ts";

const ENTRY = "virtual:page";
const COMPONENT = fileURLToPath(new URL("../src/components/PageRun.tsx", import.meta.url));
/** The period of the reads of the test, in milliseconds. A loop that goes on after a close sends many reads in the wait below. */
const EVERY = 100;
const ON_THE_WAY = 500;
const LISTEN = 1500;

const chrome = process.env["BROWSER_PATH"] ?? ["/usr/bin/google-chrome", "/opt/google/chrome/chrome"].find((file) => existsSync(file));
// a computer of a person can have no Chrome. In CI a missing browser fails the test.
const skipped = chrome === undefined && process.env["CI"] === undefined;

interface Attribute {
  readonly key: string;
  readonly value: { readonly stringValue?: string; readonly intValue?: number | string; readonly doubleValue?: number };
}
interface Signal {
  readonly name: string;
  readonly attributes: Readonly<Record<string, string>>;
}

const attributesOf = (list: readonly Attribute[] = []): Record<string, string> => Object.fromEntries(list.map(({ key, value }) => [key, String(value.stringValue ?? value.intValue ?? value.doubleValue)]));
const wait = (time: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, time));

const files = new Map<string, string>();
let entry = "";
let server: Server;
let origin = "";
let browser: Browser;
/** What the server got since the last page: the times of the reads, the trace headers, and the signals by kind. */
let reads: { at: number; traceparent: string | undefined }[] = [];
let got: { traces: Signal[]; metrics: Signal[]; logs: Signal[] } = { traces: [], metrics: [], logs: [] };

const bodyOf = async (req: IncomingMessage): Promise<Buffer> => {
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(part as Buffer);
  const body = Buffer.concat(parts);
  return req.headers["content-encoding"] === "gzip" ? gunzipSync(body) : body;
};

/** This function keeps the signals of one OTLP request in JSON. */
const keep = (kind: string, body: Buffer): void => {
  const sent = JSON.parse(body.toString("utf8"));
  for (const { scopeSpans = [] } of sent.resourceSpans ?? []) for (const { spans } of scopeSpans) for (const span of spans) got.traces.push({ name: span.name, attributes: { ...attributesOf(span.attributes), trace: span.traceId } });
  for (const { scopeMetrics = [] } of sent.resourceMetrics ?? []) for (const { metrics } of scopeMetrics) for (const metric of metrics) got.metrics.push({ name: metric.name, attributes: {} });
  for (const { scopeLogs = [] } of sent.resourceLogs ?? []) for (const { logRecords } of scopeLogs) for (const record of logRecords) got.logs.push({ name: record.eventName ?? kind, attributes: attributesOf(record.attributes) });
};

beforeAll(async () => {
  if (skipped) return;
  const result = (await build({
    configFile: false,
    logLevel: "warn",
    base: "/",
    define: { "import.meta.env.BASE_URL": '"/"' },
    plugins: [
      {
        name: "page",
        resolveId: (id) => (id === ENTRY ? ENTRY : null),
        load: (id) =>
          id === ENTRY
            ? `import { createElement } from "react"; import { createRoot } from "react-dom/client"; import PageRun from ${JSON.stringify(COMPONENT)};
               createRoot(document.querySelector("main")).render(createElement(PageRun, { path: "/file", every: ${EVERY} }));`
            : null,
      },
    ],
    build: { write: false, minify: false, modulePreload: false, rollupOptions: { input: ENTRY } },
  })) as Rolldown.RolldownOutput;
  for (const file of result.output) {
    if (file.type !== "chunk") continue;
    files.set(`/${file.fileName}`, file.code);
    if (file.isEntry) entry = `/${file.fileName}`;
  }
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const file = files.get(url.pathname);
    if (file !== undefined) return void res.writeHead(200, { "content-type": "text/javascript" }).end(file);
    if (url.pathname === "/file") {
      reads.push({ at: performance.now(), traceparent: req.headers["traceparent"] as string | undefined });
      return void res.end("{}");
    }
    if (url.pathname.startsWith("/v1/")) {
      return void bodyOf(req).then((body) => {
        keep(url.pathname.slice(4), body);
        res.writeHead(200, { "content-type": "application/json" }).end("{}");
      });
    }
    const script = url.pathname === "/page" ? `<main></main><script type="module" src="${entry}"></script>` : "";
    return void res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>${url.pathname}</title>${script}`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch({
    ...(chrome === undefined ? { channel: "chrome" } : { executablePath: chrome }),
    args: ["--disable-gpu"],
    // Playwright stops the back/forward cache by default, and the third way needs it
    ignoreDefaultArgs: ["--disable-back-forward-cache"],
  });
}, 120_000);

afterAll(async () => {
  await browser?.close();
  server?.close();
});

/** This function opens the page and waits for three reads. */
const openPage = async (context: BrowserContext, way: Way, search: string): Promise<Page> => {
  let page = await context.newPage();
  if (way === LEAVE) {
    // a page with an opener does not go into the back/forward cache
    await page.goto(`${origin}/other`);
    const [child] = await Promise.all([page.waitForEvent("popup"), page.evaluate((url) => void window.open(url), `${origin}/page${search}`)]);
    page = child;
  } else await page.goto(`${origin}/page${search}`);
  await expect.poll(() => reads.length, { timeout: 20_000 }).toBeGreaterThanOrEqual(3);
  return page;
};

const closePage = async (page: Page, way: Way): Promise<void> => {
  if (way === CLOSE) await page.close({ runBeforeUnload: true });
  else await page.goto(`${origin}/other`);
};

/** This function gives the count of the reads that came in a time with no page, after the reads on their way. */
const readsAfter = async (at: number): Promise<number> => {
  await wait(ON_THE_WAY + LISTEN);
  return reads.filter((read) => read.at > at + ON_THE_WAY).length;
};

describe.skipIf(skipped)("the service of the page in a real browser", () => {
  for (const way of [CLOSE, LEAVE, KEEP])
    it(`stops with ${way.name}`, { timeout: 90_000 }, async () => {
      reads = [];
      got = { traces: [], metrics: [], logs: [] };
      const context = await browser.newContext();
      try {
        const page = await openPage(context, way, `?collector=${encodeURIComponent(origin)}`);
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await closePage(page, way);
        const at = performance.now();
        expect(await readsAfter(at), "reads after the close").toBe(0);

        // each resource closed one time, the last one first, and a different page of the site reads the record of that
        const reader = await context.newPage();
        await reader.goto(`${origin}/other`);
        const last = JSON.parse((await reader.evaluate((key) => localStorage.getItem(key), LAST_RUN)) ?? "null") as PageRunFacts;
        expect(last).toMatchObject({ run: 1, state: "stopped", closed: ["the view", "the record"], page: way.closes.to });
        await reader.close();

        // the three signals came to the collector, and each read has the trace of its span
        const names = (list: readonly Signal[]): Set<string> => new Set(list.map((each) => each.name));
        expect(names(got.logs)).toContain("page.run.started");
        const ended = got.logs.filter((log) => log.name === "page.run.ended");
        expect(ended.map((log) => log.attributes)).toEqual([expect.objectContaining({ "page.run": "1", "page.state": way.closes.to })]);
        expect([...names(got.metrics)]).toEqual(expect.arrayContaining(["http.client.request.duration"]));
        const spans = new Set(got.traces.map((span) => span.attributes["trace"]));
        expect(reads.length).toBeGreaterThanOrEqual(3);
        expect(reads.slice(0, 3).every((read) => spans.has(read.traceparent?.split("-")[1] ?? ""))).toBe(true);

        if (way.returns !== null) {
          const before = reads.length;
          await page.goBack({ waitUntil: "commit" });
          await expect.poll(() => reads.length, { timeout: 20_000 }).toBeGreaterThan(before + 1);
          await page.locator('tr[data-run="2"][data-state="runs"]').waitFor();
          expect(await page.locator('tr[data-run="1"]').getAttribute("data-state")).toBe("stopped");
          expect(await page.locator('tr[data-run="1"] td').last().textContent()).toBe("the view, then the record: the browser put the page in its cache");
        }
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    });

  it("shows the error of a read with no network, and goes on when the network is back", { timeout: 60_000 }, async () => {
    reads = [];
    const context = await browser.newContext();
    try {
      const page = await openPage(context, CLOSE, "");
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await context.setOffline(true);
      const view = page.getByText(/Failed to fetch/).first();
      await view.waitFor();
      await context.setOffline(false);
      await view.waitFor({ state: "detached" });
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("sends no signal with no collector, and names a collector of a different computer", { timeout: 60_000 }, async () => {
    reads = [];
    got = { traces: [], metrics: [], logs: [] };
    const context = await browser.newContext();
    try {
      const page = await openPage(context, CLOSE, `?collector=${encodeURIComponent("https://collector.example")}`);
      expect(await page.getByText("collector.example is not this computer").count()).toBe(1);
      await closePage(page, CLOSE);
      await wait(ON_THE_WAY);
      expect(got).toEqual({ traces: [], metrics: [], logs: [] });
    } finally {
      await context.close();
    }
  });
});
