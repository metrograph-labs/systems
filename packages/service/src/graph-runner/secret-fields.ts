// The secret references of a config: `{ "env": "DB_PASSWORD" }` names a variable of the environment. The graph holds the name
// only, thus a file, a page and a problem of a check show no secret.

import { isRecord } from "@mark1russell7/optional/read";
import type { JsonSchema } from "@mark1russell7/optional/schema";
import type { SecretReference } from "./types.ts";

/** This function tells if a value of a config is a secret reference: a record with the one field `env`. */
const isReference = (value: unknown): value is SecretReference => isRecord(value) && typeof value["env"] === "string" && Object.keys(value).length === 1;

/** This function gives a copy of a value with the text of `resolve` in place of each secret reference. */
export const mapSecrets = <T>(value: T, resolve: (variable: string) => string): T => {
  const walk = (each: unknown): unknown => {
    if (isReference(each)) return resolve(each.env);
    if (Array.isArray(each)) return each.map(walk);
    if (isRecord(each)) return Object.fromEntries(Object.entries(each).map(([key, inner]) => [key, walk(inner)]));
    return each;
  };
  return walk(value) as T;
};

/** This mark takes the place of a secret text in a config that a view shows. */
export const HIDDEN: { readonly hidden: true } = { hidden: true };

type Fields = Readonly<Record<string, unknown>>;

const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const valuesOf = (value: unknown): readonly unknown[] => (isRecord(value) ? Object.values(value) : []);

/** This function gives the schema at a local reference, or undefined for another reference. */
const target = (root: JsonSchema, ref: string): unknown => {
  if (ref !== "#" && !ref.startsWith("#/")) return undefined;
  const steps = ref.split("/").slice(1).map((step) => decodeURIComponent(step).replaceAll("~1", "/").replaceAll("~0", "~"));
  return steps.reduce<unknown>((at, step) => (isRecord(at) || Array.isArray(at) ? (at as Fields)[step] : undefined), root);
};

/**
 * This function gives each schema that applies to a value: the schema, its branches and its references. A reference that the
 * function cannot follow counts as a secret, thus no text gets out through it.
 */
const applied = (root: JsonSchema, schemas: readonly unknown[]): readonly Fields[] => {
  const found = new Set<Fields>();
  const add = (schema: unknown): void => {
    if (!isRecord(schema) || found.has(schema)) return;
    found.add(schema);
    for (const word of ["allOf", "anyOf", "oneOf"]) listOf(schema[word]).forEach(add);
    for (const word of ["if", "then", "else"]) add(schema[word]);
    valuesOf(schema["dependentSchemas"]).forEach(add);
    for (const word of ["$ref", "$dynamicRef"]) if (typeof schema[word] === "string") add(target(root, schema[word]) ?? { writeOnly: true });
  };
  schemas.forEach(add);
  return [...found];
};

/** This function gives the schemas of one field of a record. */
const fieldSchemas = (schemas: readonly Fields[], key: string): readonly unknown[] =>
  schemas.flatMap((schema) => {
    const { properties, patternProperties, additionalProperties, unevaluatedProperties } = schema;
    const named = [
      ...(isRecord(properties) && Object.hasOwn(properties, key) ? [properties[key]] : []),
      ...(isRecord(patternProperties) ? Object.entries(patternProperties).flatMap(([pattern, each]) => (new RegExp(pattern, "u").test(key) ? [each] : [])) : []),
    ];
    return [...(named.length > 0 ? named : [additionalProperties]), unevaluatedProperties];
  });

/** This function gives the schemas of one item of a list. */
const itemSchemas = (schemas: readonly Fields[], index: number): readonly unknown[] =>
  schemas.flatMap(({ prefixItems, items, contains, unevaluatedItems }) => [listOf(prefixItems)[index] ?? items, contains, unevaluatedItems]);

/**
 * This function gives a config that a view can show. The schema of the type marks each secret with `writeOnly`, as
 * `SECRET_SCHEMA` does. A secret reference stays, because it is only a name. Each other secret value becomes `HIDDEN`.
 */
export const shownConfig = (schema: JsonSchema, config: unknown): unknown => {
  const walk = (value: unknown, given: readonly unknown[]): unknown => {
    const schemas = applied(schema, given);
    if (schemas.some((each) => each["writeOnly"] === true)) return isReference(value) ? value : HIDDEN;
    if (Array.isArray(value)) return value.map((each, index) => walk(each, itemSchemas(schemas, index)));
    if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, walk(each, fieldSchemas(schemas, key))]));
    return value;
  };
  return walk(config, [schema]);
};
