// The secret references of a config: `{ "env": "DB_PASSWORD" }` names a variable of the environment. The graph holds the name
// only, thus a file, a page and a problem of a check show no secret.

import { isRecord } from "@mark1russell7/optional/read";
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
