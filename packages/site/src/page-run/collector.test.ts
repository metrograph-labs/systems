import { describe, expect, it } from "vitest";
import { collectorOf } from "./collector.ts";

const at = (collector: string): string => `https://site.example/systems/lab/page/?collector=${encodeURIComponent(collector)}`;

describe("the collector of the page", () => {
  it("is nothing by default", () => {
    expect(collectorOf("https://site.example/lab/page/")).toEqual({ endpoint: null, problem: null });
    expect(collectorOf(at(""))).toEqual({ endpoint: null, problem: null });
  });

  it("is an address on this computer or on the site", () => {
    expect(collectorOf(at("http://localhost:4318")).endpoint).toBe("http://localhost:4318");
    expect(collectorOf(at("http://127.0.0.1:4318/")).endpoint).toBe("http://127.0.0.1:4318");
    expect(collectorOf(at("http://[::1]:4318/otlp/")).endpoint).toBe("http://[::1]:4318/otlp");
    expect(collectorOf(at("https://site.example/otlp?key=1#x")).endpoint).toBe("https://site.example/otlp");
  });

  it.each(["https://collector.example", "http://localhost.collector.example", "http://localhost@collector.example", "javascript:alert(1)", "file:///etc/hosts", "localhost:4318", "no address"])("is not %s", (text) => {
    const { endpoint, problem } = collectorOf(at(text));
    expect(endpoint).toBeNull();
    expect(problem).toMatch(/is not/);
  });
});
