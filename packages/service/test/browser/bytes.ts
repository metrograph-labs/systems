// The bytes that a page downloads for the service. This file builds the code of a page in memory, as the bundler of an
// app does it, and it counts the bytes. src/browser-bytes.test.ts holds each limit.

import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { build } from "tsdown";
import { PACKAGE } from "./files.ts";

/** A budget is the most bytes that one piece of code of a page can have, after the minifier and gzip. */
export interface Budget {
  /** This text names the code in the README. */
  readonly name: string;
  /** This path is the module that the bundle starts from, relative to the package. */
  readonly file: string;
  /** This count is the limit in bytes, after gzip. */
  readonly limit: number;
}

/**
 * These are the budgets of a page. Each limit is about 5% above the measured bytes of 2026-12-28: 25,272 and 42,679.
 * A change that needs more raises the limit in the same pull request, with its reason.
 */
export const BUDGETS: readonly Budget[] = [
  { name: "The entry `/browser`", file: "src/browser.ts", limit: 26_500 },
  { name: "A page with a service, its two clients and a loop", file: "test/page/page.ts", limit: 44_700 },
];

/** These are the facts of one bundle. */
export interface Bundle {
  /** This count is the bytes after the minifier. */
  readonly minified: number;
  /** This count is the bytes after the minifier and gzip. */
  readonly gzip: number;
  /** These modules load with the code. A page cannot load a module by its bare name, thus the list must be empty. */
  readonly atLoad: readonly string[];
  /** These modules load only at a call: the drivers of Node, which the clients of a page do not use. */
  readonly atCall: readonly string[];
}

/** This function builds the code of one file for a browser, with the packages of the workspace in it. It writes no file. */
export const bundleOf = async (file: string): Promise<Bundle> => {
  const { bundles } = await build({
    cwd: PACKAGE,
    config: false,
    entry: { page: join(PACKAGE, file) },
    format: "esm",
    platform: "browser",
    target: "es2022",
    dts: false,
    clean: false,
    write: false,
    minify: true,
    logLevel: "silent",
    deps: { alwaysBundle: [/^@mark1russell7\//] },
  });
  const chunks = bundles.flatMap((bundle) => bundle.chunks).flatMap((chunk) => (chunk.type === "chunk" ? [chunk] : []));
  if (chunks.length === 0) throw new Error(`the bundle of ${file} has no code`);
  const own = new Set(chunks.map((chunk) => chunk.fileName));
  const names = (lists: readonly (readonly string[])[]): string[] => [...new Set(lists.flat())].filter((name) => !own.has(name)).sort();
  const sum = (count: (code: string) => number): number => chunks.reduce((total, chunk) => total + count(chunk.code), 0);
  return {
    minified: sum((code) => Buffer.byteLength(code)),
    gzip: sum((code) => gzipSync(code, { level: 9 }).byteLength),
    atLoad: names(chunks.map((chunk) => chunk.imports)),
    atCall: names(chunks.map((chunk) => chunk.dynamicImports)),
  };
};
