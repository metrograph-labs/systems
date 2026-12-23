import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { BuildPackages } from "./cell.ts";

/**
 * This module gives the packages that a build takes from an install of the caller (`BuildImage.packages`). The install
 * is the pinned one: its lockfile goes into the context, and each package has the version of that lockfile. Thus an
 * image of Node.js from a pnpm workspace needs no copy of the packages in the repository, and no install in Docker.
 */

/** A closure package is one package of a build: its name, its version, and the real folder of its install. */
export interface ClosurePackage {
  readonly name: string;
  readonly version: string;
  readonly folder: string;
}

/** These are the fields of a package.json that the closure reads. */
interface Manifest {
  readonly version?: string;
  readonly main?: string;
  readonly exports?: unknown;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
  readonly bundleDependencies?: unknown;
  readonly bundledDependencies?: unknown;
}

/** This pattern matches the name of an npm package, with its scope or with none. */
const PACKAGE_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i;

/** This pattern matches a program in TypeScript. Node.js strips no types from a file under `node_modules`. */
const TYPESCRIPT = /(?<!\.d)\.[cm]?ts$/;

const manifestOf = (folder: string): Manifest => JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as Manifest;

/** This function gives each folder from `from` up to the root. */
const foldersUp = (from: string): string[] => {
  const folders = [resolve(from)];
  for (let above = dirname(folders[0]!); above !== folders.at(-1); above = dirname(above)) folders.push(above);
  return folders;
};

/** This function gives the real folder of a package as Node.js finds it from `from`, or undefined. */
const packageFolder = (name: string, from: string): string | undefined => {
  const at = foldersUp(from)
    .map((folder) => join(folder, "node_modules", name))
    .find((folder) => existsSync(join(folder, "package.json")));
  return at === undefined ? undefined : realpathSync(at);
};

/** This function gives the packages that a package needs when it operates: its dependencies, and its peers that are not optional. */
const needsOf = (manifest: Manifest): string[] => [
  ...new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}).filter((peer) => manifest.peerDependenciesMeta?.[peer]?.optional !== true),
  ]),
];

/** This function gives the reason that a package cannot go into an image as a copy of its folder, or undefined. */
const refusalOf = (name: string, manifest: Manifest): string | undefined => {
  if (manifest.version === undefined) return `the package ${name} has no version`;
  const bundled = manifest.bundleDependencies ?? manifest.bundledDependencies;
  if (bundled === true || (Array.isArray(bundled) && bundled.length > 0)) return `the package ${name} bundles packages of its own`;
  const root = typeof manifest.exports === "object" && manifest.exports !== null ? (manifest.exports as Readonly<Record<string, unknown>>)["."] : manifest.exports;
  const program = typeof root === "string" ? root : manifest.main;
  if (program !== undefined && TYPESCRIPT.test(program)) return `the package ${name} starts at ${program}, and Node.js strips no types under node_modules`;
  return undefined;
};

/**
 * This function gives each package that `imports` need when they operate, from the install that `from` sees. The list
 * has the packages, their dependencies and their peers, in the order of their names. An optional dependency is
 * not in it, because it is often a program for the platform of the machine, not of the image.
 *
 * The folder `node_modules` of an image is flat. Thus two versions of one name stop the function, and the error names
 * the two packages that need them.
 */
export const closureOf = (imports: readonly string[], from: string): ClosurePackage[] => {
  const found = new Map<string, ClosurePackage & { readonly by: string }>();
  const queue = imports.map((name) => ({ name, from, by: "the build" }));
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const { name, by } = next;
    const folder = packageFolder(name, next.from);
    if (folder === undefined) throw new Error(`${by} needs the package ${name}, and the install does not have it`);
    const seen = found.get(name);
    if (seen?.folder === folder) continue;
    const manifest = manifestOf(folder);
    const refusal = refusalOf(name, manifest);
    if (refusal !== undefined) throw new Error(refusal);
    const version = manifest.version!;
    if (seen !== undefined) {
      if (seen.version === version) continue;
      throw new Error(`${seen.by} needs ${name} ${seen.version}, and ${by} needs ${name} ${version}: an image holds one version of each package`);
    }
    found.set(name, { name, version, folder, by });
    for (const need of needsOf(manifest)) queue.push({ name: need, from: folder, by: name });
  }
  return [...found.values()]
    .map(({ name, version, folder }) => ({ name, version, folder }))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
};

/** This function gives each file of a package in a stable sequence, but not the packages that its install put in it. */
const filesOf = (folder: string, at = ""): string[] =>
  readdirSync(join(folder, at))
    .filter((name) => at !== "" || name !== "node_modules")
    .sort()
    .flatMap((name) => {
      const path = at === "" ? name : `${at}/${name}`;
      return statSync(join(folder, path)).isDirectory() ? filesOf(folder, path) : [path];
    });

/** These are the lockfiles of an install, in the order of the search in each folder. */
const INSTALL_LOCKS = ["pnpm-lock.yaml", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "bun.lock"] as const;

/** This function gives the lockfile of an install: the first one in `from` or in a folder above it. */
const lockOf = (from: string): { readonly file: string; readonly name: string } | undefined =>
  foldersUp(from)
    .flatMap((folder) => INSTALL_LOCKS.map((name) => ({ file: join(folder, name), name })))
    .find(({ file }) => existsSync(file));

/**
 * This function gives the packages from a registry that a pnpm lockfile does not hold at the version of the install. The
 * lockfile holds a package from a URL or a file by its source (`name@https:...`), thus its version is not examined.
 */
const staleOf = (closure: readonly ClosurePackage[], lock: string): string[] => {
  const keys = new Set([...lock.matchAll(/^ {2}'?([^\s':()]+)/gm)].map((match) => match[1]!));
  const bySource = new Set([...keys].flatMap((key) => /^(.+)@[a-z][a-z+]*$/.exec(key)?.[1] ?? []));
  return closure
    .filter(({ name, folder }) => folder.split(/[/\\]/).includes("node_modules") && !bySource.has(name))
    .map(({ name, version }) => `${name}@${version}`)
    .filter((id) => !keys.has(id));
};

/** This function gives the problems of the packages of a build, as data (`BuildImage.packages`). */
export const packagesProblems = (packages: unknown): string[] => {
  const { from, imports } = (packages ?? {}) as Partial<Record<keyof BuildPackages, unknown>>;
  const problems = typeof from === "string" && from.length > 0 ? [] : ["the packages of the build name no folder"];
  if (!Array.isArray(imports) || imports.length === 0) return [...problems, "the packages of the build name no import"];
  return [...problems, ...imports.filter((name) => typeof name !== "string" || !PACKAGE_NAME.test(name)).map((name) => `${String(name)} is not the name of a package`)];
};

/** The staged packages are what the packages of a build add to its context. */
export interface StagedPackages {
  /** These are the files: each one with its path in the context, under `node_modules`. */
  readonly files: ReadonlyArray<{ readonly file: string; readonly at: string }>;
  /** This is the lockfile of the install, with its name. */
  readonly lock: { readonly file: string; readonly name: string };
  /** These are the versions of the packages by their names. */
  readonly versions: Readonly<Record<string, string>>;
}

/**
 * This function gives the files that the packages of a build add to its context. It fails when no lockfile pins the
 * install. It also fails when a pnpm lockfile does not hold a package at its installed version: the install is then old.
 */
export const stagedPackages = ({ from, imports }: BuildPackages): StagedPackages => {
  const lock = lockOf(from);
  if (lock === undefined) throw new Error("the install of the packages has no lockfile");
  const closure = closureOf(imports, from);
  const stale = lock.name === "pnpm-lock.yaml" ? staleOf(closure, readFileSync(lock.file, "utf8")) : [];
  if (stale.length > 0) throw new Error(`the lockfile does not hold ${stale.join(", ")}: install the workspace again`);
  return {
    files: closure.flatMap(({ name, folder }) => filesOf(folder).map((path) => ({ file: join(folder, path), at: `node_modules/${name}/${path}` }))),
    lock,
    versions: Object.fromEntries(closure.map(({ name, version }) => [name, version])),
  };
};
