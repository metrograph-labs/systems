import { describe, expect, it } from "vitest";
import { redisClientType } from "../node-types.ts";
import { HIDDEN, shownConfig } from "./secret-fields.ts";
import { SECRET_SCHEMA } from "./types.ts";

describe("the config of a node in a view (SYS-180)", () => {
  it("hides a secret text and keeps the name of a secret reference", () => {
    const config = { host: "db.example", port: 6379, password: "s3cret", username: { env: "DB_USER" }, knobs: {}, checks: { poll: {}, steps: {} } };
    const shown = shownConfig(redisClientType().config, config);
    expect(shown).toEqual({ ...config, host: HIDDEN, password: HIDDEN });
    expect(JSON.stringify(shown)).not.toContain("s3cret");
  });

  it("finds a secret below each keyword that applies to a value", () => {
    const at = (schema: Record<string, unknown>, config: unknown) => JSON.stringify(shownConfig(schema, config));
    const field = { properties: { key: SECRET_SCHEMA } };
    const cases: ReadonlyArray<readonly [Record<string, unknown>, unknown]> = [
      [field, { key: "s3cret" }],
      [{ additionalProperties: SECRET_SCHEMA }, { any: "s3cret" }],
      [{ unevaluatedProperties: SECRET_SCHEMA }, { any: "s3cret" }],
      [{ patternProperties: { "^k": SECRET_SCHEMA } }, { key: "s3cret" }],
      [{ allOf: [field] }, { key: "s3cret" }],
      [{ anyOf: [{ properties: { key: { type: "string" } } }, field] }, { key: "s3cret" }],
      [{ oneOf: [field] }, { key: "s3cret" }],
      [{ if: true, then: field }, { key: "s3cret" }],
      [{ dependentSchemas: { key: field } }, { key: "s3cret" }],
      [{ properties: { list: { items: SECRET_SCHEMA } } }, { list: ["s3cret"] }],
      [{ properties: { list: { prefixItems: [SECRET_SCHEMA] } } }, { list: ["s3cret"] }],
      [{ $defs: { "a/b": field }, $ref: "#/$defs/a~1b" }, { key: "s3cret" }],
      // a tree of itself has an end, and a reference to another document hides the value
      [{ properties: { key: SECRET_SCHEMA, next: { $ref: "#" } } }, { next: { next: { key: "s3cret" } } }],
      [{ properties: { key: { $ref: "https://example.com/key" } } }, { key: "s3cret" }],
      [{ properties: { key: SECRET_SCHEMA } }, { key: { value: "s3cret", env: "NAME" } }],
    ];
    for (const [schema, config] of cases) expect(at(schema, config), JSON.stringify(schema)).not.toContain("s3cret");
  });

  it("keeps each value that no secret mark covers", () => {
    const schema = { properties: { key: SECRET_SCHEMA }, patternProperties: { "^x": { type: "string" } }, additionalProperties: false };
    expect(shownConfig(schema, { port: 1, list: [{ a: null }], xy: "text" })).toEqual({ port: 1, list: [{ a: null }], xy: "text" });
    expect(shownConfig(true, { a: 1 })).toEqual({ a: 1 });
  });
});
