import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { lastRun, type PageRunFacts } from "../page-run/run.ts";
import PageRun, { lastLine, RunTable } from "./PageRun.tsx";

const stopped: PageRunFacts = { run: 1, state: "stopped", reads: 4, failures: 1, took: 12, closed: ["the view", "the record"], page: "frozen" };

describe("the view of the service in a page", () => {
  it("starts nothing before the browser has it", () => {
    const html = renderToStaticMarkup(<PageRun />);
    expect(html).toContain("Not started");
    expect(html).toContain("The page sends no signal.");
    expect(html).not.toContain("data-run=");
  });

  it("tells what closed, in the order of the close, and why", () => {
    const html = renderToStaticMarkup(<RunTable runs={[stopped]} />);
    expect(html).toContain("the view, then the record: the browser put the page in its cache");
    expect(lastLine(stopped)).toBe("Before this load, run 1 read the file 4 times and closed the view, then the record.");
  });
});

describe("the record of the last run", () => {
  const storage = (value: string | null) => ({ getItem: () => value, setItem: () => undefined });
  it("comes back from the storage", () => expect(lastRun(storage(JSON.stringify(stopped)))).toEqual(stopped));
  it.each([null, "", "{", "{}", "null", "3"])("is null for %j", (value) => expect(lastRun(storage(value))).toBeNull());
  it("is null for a storage that throws", () => {
    const closed = { getItem: () => { throw new Error("closed"); }, setItem: () => undefined };
    expect(lastRun(closed)).toBeNull();
  });
});
