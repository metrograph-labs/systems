// The stacked view of the atlas in a real browser: the 3D stage opens, it draws the tokens, and it gives the part that the reader
// selects. The test also takes away WebGL 2, the code of the stage and its start, and each time the page keeps the flat view.
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CATALOG } from "../src/atlas/catalog.ts";
import { litAt, marksOf, movingAt, tokensOf } from "../src/atlas/marks.ts";
import { REQUEST_SCENE, REQUEST_STORY } from "../src/atlas/request.ts";
import { STACK_LINES } from "../src/components/AtlasStack.tsx";
import { bundlePage, htmlOf, launchBrowser, listen, SKIP_BROWSER } from "./page-browser.ts";

const at = (file: string): string => JSON.stringify(fileURLToPath(new URL(`../src/${file}`, import.meta.url)));
/** The page has the scene of one request, and a function `show(progress)` that moves its tokens. */
const SOURCE = `
  import { createElement, useState } from "react";
  import { createRoot } from "react-dom/client";
  import AtlasStack from ${at("components/AtlasStack.tsx")};
  import { CATALOG } from ${at("atlas/catalog.ts")};
  import { marksOf, tokensOf } from ${at("atlas/marks.ts")};
  import { REQUEST_SCENE, REQUEST_STORY } from ${at("atlas/request.ts")};
  const marks = marksOf(REQUEST_SCENE, CATALOG, 720);
  const tokens = tokensOf(marks, REQUEST_STORY, "steps");
  function Page() {
    const [progress, show] = useState(0);
    const [selected, select] = useState("nic");
    window.show = show;
    return createElement("div", { "data-selected": selected }, createElement(AtlasStack, { scene: REQUEST_SCENE, marks, tokens, progress, selected, select, label: "the scene", flat: createElement("p", null, "the flat view") }));
  }
  createRoot(document.querySelector("main")).render(createElement(Page));`;
/** The real styles of the page. They hide the box until the stage is open, thus the stage starts in a box with no size. */
const STYLE = `<style>${readFileSync(new URL("../src/styles/atlas.css", import.meta.url), "utf8")}</style>`;

/** Two moments of one token on its way. The same parts are lit at the two, thus only the place of the token changes. */
const momentsOf = (): readonly [number, number] => {
  const tokens = tokensOf(marksOf(REQUEST_SCENE, CATALOG, 720), REQUEST_STORY, "steps");
  const step = 0.02;
  for (let first = 0; first + step <= 1; first += step / 4) {
    const [a, b] = [first, first + step];
    if (movingAt(tokens, a).length > 0 && movingAt(tokens, b).length > 0 && [...litAt(tokens, a)].join() === [...litAt(tokens, b)].join()) return [a, b];
  }
  throw new Error("no token moves with the same parts lit");
};

let server: Server;
let origin = "";
let browser: Browser;

beforeAll(async () => {
  if (SKIP_BROWSER) return;
  const { entry, files } = await bundlePage(SOURCE);
  server = createServer((req, res) => {
    const file = files.get(req.url ?? "/");
    if (file !== undefined) return void res.writeHead(200, { "content-type": file.type }).end(file.text);
    return void res.writeHead(200, { "content-type": "text/html" }).end(htmlOf(entry, STYLE));
  });
  origin = await listen(server);
  browser = await launchBrowser();
}, 120_000);

afterAll(async () => {
  await browser?.close();
  server?.close();
});

/** This function opens the page after `before`, runs `use`, and gives the errors that no code caught. */
const withPage = async (before: (page: Page) => Promise<unknown>, use: (page: Page) => Promise<void>): Promise<void> => {
  const page = await browser.newPage({ viewport: { width: 900, height: 700 }, reducedMotion: "reduce" });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await before(page);
    await page.goto(origin);
    await use(page);
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
};

describe.skipIf(SKIP_BROWSER)("the stacked view in a real browser", { timeout: 60_000 }, () => {
  it("opens the stage, moves the tokens, and selects a part", () =>
    withPage(
      async () => undefined,
      async (page) => {
        await page.locator('.at-stack[data-state="open"] canvas').waitFor();
        expect(await page.getByText("the flat view", { exact: true }).count()).toBe(0);
        // the box had no size at the start of the stage, thus the stage must fit its drawing and its labels again
        const box = (await page.locator(".at-stack").boundingBox())!;
        expect(await page.locator(".at-stack canvas").boundingBox()).toEqual(box);
        expect(box.height).toBeGreaterThanOrEqual(360);
        const places = async (): Promise<number> => {
          const labels = await Promise.all((await page.locator('.at-stack .visuals-label[data-kind="part"]').all()).map((label) => label.boundingBox()));
          const inside = labels.filter((label) => label !== null && label.width > 0 && label.x >= box.x && label.y >= box.y && label.x + label.width <= box.x + box.width && label.y + label.height <= box.y + box.height);
          return new Set(inside.map((label) => `${Math.round(label!.x)} ${Math.round(label!.y)}`)).size;
        };
        await expect.poll(places).toBeGreaterThanOrEqual(5);
        const picture = async (progress: number): Promise<string> => {
          await page.evaluate((value) => (window as unknown as { show(value: number): void }).show(value), progress);
          // two pictures of the browser pass, thus the stage drew the new progress
          await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          return (await page.locator(".at-stack canvas").screenshot()).toString("base64");
        };
        const [start, end] = momentsOf();
        const [first, later, again] = [await picture(start), await picture(end), await picture(start)];
        expect(later).not.toBe(first);
        expect(again).toBe(first);

        await page.locator("summary").click();
        const part = page.getByRole("group", { name: "The parts of the stack" }).getByRole("button").first();
        await part.click();
        expect(await part.getAttribute("aria-pressed")).toBe("true");
        expect(await picture(start)).not.toBe(first);
      },
    ));

  it.each([
    ["no-webgl", (page: Page) => page.addInitScript(() => { HTMLCanvasElement.prototype.getContext = () => null; })],
    ["no-code", (page: Page) => page.route(/\/stack-[^/]*\.js$/, (route) => route.abort())],
    ["failed", (page: Page) => page.addInitScript(() => { window.ResizeObserver = class { constructor() { throw new Error("no observer"); } } as unknown as typeof ResizeObserver; })],
  ] as const)("keeps the flat view and tells the cause: %s", (state, before) =>
    withPage(before, async (page) => {
      await page.getByText(STACK_LINES[state]).waitFor();
      expect(await page.getByText("the flat view", { exact: true }).count()).toBe(1);
      expect(await page.locator(`.at-stack[data-state="${state}"]`).locator("*").count()).toBe(0);
    }),
  );
});
