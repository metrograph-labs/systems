import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { build, type Rolldown } from "vite";

/**
 * This value is true on a computer that is not in CI. There the browser tests start only with `BROWSER_PATH=<file>`, because
 * other work on that computer changes their time. In CI a missing browser fails them.
 */
export const SKIP_BROWSER: boolean = process.env["CI"] === undefined && process.env["BROWSER_PATH"] === undefined;

/** The scripts and the style sheets of a page of a test. */
export interface PageBundle {
  /** The address of the first script. */
  readonly entry: string;
  /** Each script and each style sheet, by its address. A script loads the sheets that it imports. */
  readonly files: ReadonlyMap<string, { readonly type: string; readonly text: string }>;
}

const ENTRY = "virtual:page";

/** This function makes the scripts of a page from the source of its first module, as the build of the site does. */
export const bundlePage = async (source: string): Promise<PageBundle> => {
  const result = (await build({
    configFile: false,
    logLevel: "warn",
    base: "/",
    define: { "import.meta.env.BASE_URL": '"/"' },
    plugins: [{ name: "page", resolveId: (id) => (id === ENTRY ? ENTRY : null), load: (id) => (id === ENTRY ? source : null) }],
    build: { write: false, minify: false, modulePreload: false, rollupOptions: { input: ENTRY } },
  })) as Rolldown.RolldownOutput;
  const chunks = result.output.filter((file) => file.type === "chunk");
  const entry = chunks.find((file) => file.isEntry);
  if (entry === undefined) throw new Error("the bundle has no first script");
  return {
    entry: `/${entry.fileName}`,
    files: new Map(
      result.output.map((file) => [`/${file.fileName}`, file.type === "chunk" ? { type: "text/javascript", text: file.code } : { type: file.fileName.endsWith(".css") ? "text/css" : "application/octet-stream", text: String(file.source) }]),
    ),
  };
};

/** This function gives the HTML of a page with an element `<main>` and a first script. */
export const htmlOf = (entry: string | null, head = ""): string => `<!doctype html>${head}<main></main>${entry === null ? "" : `<script type="module" src="${entry}"></script>`}`;

/** This function starts a server on a free port of this computer, and gives its origin. */
export const listen = async (server: Server): Promise<string> => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

/** This function starts the Chrome of the runner, or the browser of `BROWSER_PATH`. WebGL operates on the processor. */
export const launchBrowser = (): Promise<Browser> => {
  const file = process.env["BROWSER_PATH"];
  return chromium.launch({
    ...(file === undefined ? { channel: "chrome" } : { executablePath: file }),
    args: ["--disable-gpu", "--enable-unsafe-swiftshader"],
    // Playwright stops the back/forward cache by default, and a page that comes back needs it
    ignoreDefaultArgs: ["--disable-back-forward-cache"],
  });
};
