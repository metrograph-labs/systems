import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * This file is the lockfile of the workspace. An image of a lab has an `npm-lock.json` of its own, which pins the system that the lab
 * measures. Such an image can hold an old copy of this package, and this test does not read it.
 */
const LOCKFILE = new URL("../../../pnpm-lock.yaml", import.meta.url);

/**
 * This function gives each version of the package that a lockfile of pnpm takes from npm. A key of a package has the form
 * `'@scope/name@1.2.3':`, and the key of a snapshot also has its peers in parentheses.
 */
function npmVersions(lockfile: string, name: string): readonly string[] {
  const versions = new Set<string>();
  for (const line of lockfile.split("\n")) {
    const key = /^ {2}'?(@?[^@'\s]+)@([^'(:\s]+)/.exec(line);
    if (key?.[1] === name && key[2] !== undefined) versions.add(key[2]);
  }
  return [...versions].sort();
}

/** This function gives each form in which a user of the package gets it: a version from npm, or the link to the workspace. */
function usedForms(lockfile: string, name: string): readonly string[] {
  const forms = new Set<string>();
  for (const line of lockfile.split("\n")) {
    const use = /^ {6,}'?(@?[^@'\s]+?)'?: ([^\s(]+)/.exec(line);
    if (use?.[1] === name && use[2] !== undefined) forms.add(use[2].startsWith("link:") ? "workspace" : use[2]);
  }
  return [...forms].sort();
}

describe("the copies of this package in the lockfile of the workspace", () => {
  const lockfile = readFileSync(LOCKFILE, "utf8");

  it("has no copy from npm, thus each package of the workspace gets the limits of this source", () => {
    expect(npmVersions(lockfile, "@mark1russell7/quantity")).toEqual([]);
    expect(usedForms(lockfile, "@mark1russell7/quantity")).toEqual(["workspace"]);
  });

  it("sees a copy from npm in the two sections of a lockfile", () => {
    const old = [
      "packages:",
      "  '@mark1russell7/quantity@0.4.8':",
      "    resolution: {integrity: sha512-x}",
      "snapshots:",
      "  '@mark1russell7/algebra@0.8.10(zod@4.6.7)':",
      "    dependencies:",
      "      '@mark1russell7/quantity': 0.4.8(zod@4.6.7)",
      "  '@mark1russell7/quantity@0.5.4(zod@4.6.7)':",
      "    dependencies:",
      "      '@mark1russell7/service': link:packages/service",
    ].join("\n");
    expect(npmVersions(old, "@mark1russell7/quantity")).toEqual(["0.4.8", "0.5.4"]);
    expect(usedForms(old, "@mark1russell7/quantity")).toEqual(["0.4.8"]);
    expect(usedForms(old, "@mark1russell7/service")).toEqual(["workspace"]);
  });
});
