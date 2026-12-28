// The browser gate: the query that gives the test files which a browser can operate. A test file
// is in the list when no import that loads code at run time reaches a module of Node, through this package and through
// each package that it takes. Thus a new test of a browser entry joins the gate with no change to a list.
//
// The search reads text, and it starts nothing. The config of the gate reads the list in Node.

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** This folder is the root of the package. */
export const PACKAGE: string = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** A stop is the cause that keeps a test file out of the browser: a module or a global of Node, and the path to it. */
export interface Stop {
  /** This text is the module, for example `node:net`, or the global, for example `Buffer`. */
  readonly what: string;
  /** These are the files from the test file to the file that takes it, relative to the package. */
  readonly path: readonly string[];
}

/** This function tells if a specifier is a module of Node, with or without its prefix. */
const ofNode = (specifier: string): boolean => specifier.startsWith("node:") || builtinModules.includes(specifier);

/** This function removes the comments that fill a line and the block comments. An import in a comment loads nothing. */
const code = (source: string): string => source.replace(/^\s*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "");

/** The forms that load a module when the file loads: an import, an export from a module, and `require`. A type loads nothing. */
const STATIC = [
  /(?:^|[;}\n])\s*(?:import|export)(?!\s+type\b)\s*(?:[\w$*{}\s,]*?\bfrom\s*|[\w$*{}\s,]*?\}\s*from\s*)?["']([^"'\n]+)["']/g,
  /\brequire\(\s*["']([^"'\n]+)["']\s*\)/g,
];

/** The form that loads a module at a call. The code of the package loads its Node drivers so, and only a test always makes the call. */
const LAZY = /\bimport\(\s*["']([^"'\n]+)["']\s*\)/g;

/** The form of a driver in this package: the name goes through a variable, thus the types of an optional peer stay out of the build. */
const DRIVER = /\bconst specifier(?:\s*:\s*string)?\s*=\s*["']([^"'\n]+)["']/g;

/** The globals that only Node has. The setup file of the gate gives an empty `process.env`, thus a read of it is no stop. */
const GLOBAL = /(?<![\w$.."'`/-])(Buffer|setImmediate|clearImmediate|__dirname|process(?!\.env\b))(?=[.(])/;

/** A constant that takes such a global at the load of its file, for example `export const NONE = Buffer.alloc(0)`. A function takes it only at a call. A page has no `process`, thus a read of `process.env` counts here too: the setup file of the gate hides it. */
export const AT_LOAD: RegExp = /^(?:export )?const [^=\n]*=(?![^\n]*=>)[^\n]*?(?<![\w$."'`/-])(Buffer|setImmediate|process)(?=[.(])/m;

const specifiers = (source: string, forms: readonly RegExp[]): string[] => forms.flatMap((form) => [...source.matchAll(form)].map((match) => match[1]!));

type Target = string | null | { readonly [condition: string]: Target } | readonly Target[];

/** The conditions of the exports that the bundler of the gate takes, in the sequence of the manifest. */
const CONDITIONS = new Set(["browser", "module", "import", "development", "default"]);

/** This function gives the file of a target of the exports for a browser, or nothing when a browser has none. */
const targetOf = (target: Target | undefined): string | undefined => {
  if (target === undefined || target === null) return undefined;
  if (typeof target === "string") return target;
  if (Array.isArray(target)) return target.map(targetOf).find((file) => file !== undefined);
  for (const [condition, next] of Object.entries(target as { readonly [condition: string]: Target }))
    if (CONDITIONS.has(condition)) {
      const file = targetOf(next);
      if (file !== undefined) return file;
    }
  return undefined;
};

/** This function gives the target of a key in a table of the exports or the imports. A key can have one star. */
const inTable = (table: Readonly<Record<string, Target>>, key: string): string | undefined => {
  if (table[key] !== undefined) return targetOf(table[key]);
  for (const [pattern, target] of Object.entries(table)) {
    const [head, tail, ...more] = pattern.split("*");
    if (tail === undefined || more.length > 0 || !key.startsWith(head!) || !key.endsWith(tail) || key.length < pattern.length) continue;
    return targetOf(target)?.replaceAll("*", key.slice(head!.length, key.length - tail.length));
  }
  return undefined;
};

interface Manifest {
  readonly exports?: Target;
  readonly imports?: Readonly<Record<string, Target>>;
  readonly browser?: string | Readonly<Record<string, string | false>>;
  readonly module?: string;
  readonly main?: string;
}

/** This function gives a file from a path with or without its extension, as a bundler finds it. */
const fileOf = (path: string): string | undefined =>
  [path, `${path}.js`, `${path}.cjs`, `${path}.mjs`, `${path}.ts`, join(path, "index.js")].find((file) => existsSync(file) && statSync(file).isFile());

/** This function gives the folder of the package that holds a file. */
const packageOf = (file: string): string => {
  let folder = dirname(file);
  while (!existsSync(join(folder, "package.json")) && dirname(folder) !== folder) folder = dirname(folder);
  return folder;
};

const manifests = new Map<string, Manifest>();
const manifestIn = (folder: string): Manifest => {
  const known = manifests.get(folder);
  if (known !== undefined) return known;
  const file = join(folder, "package.json");
  const manifest = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Manifest) : {};
  manifests.set(folder, manifest);
  return manifest;
};

/** This function gives the file that a browser gets for a file: the field `browser` of a manifest can change it, or remove it (`false`). */
const forBrowser = (file: string): string | false | undefined => {
  const folder = packageOf(file);
  const map = manifestIn(folder).browser;
  if (map === undefined || typeof map === "string") return file;
  for (const [from, to] of Object.entries(map))
    if (from.startsWith(".") && fileOf(resolve(folder, from)) === file) return to === false ? false : fileOf(resolve(folder, to));
  return file;
};

/** This function gives the file of a specifier for a browser, from the file that imports it. It gives `false` for a file that a browser gets empty. */
const resolved = (specifier: string, from: string): string | false | undefined => {
  if (specifier.startsWith(".")) {
    const file = fileOf(resolve(dirname(from), specifier));
    return file === undefined ? undefined : forBrowser(file);
  }
  if (specifier.startsWith("#")) {
    const root = packageOf(from);
    const target = inTable(manifestIn(root).imports ?? {}, specifier);
    const file = target === undefined ? undefined : fileOf(join(root, target));
    return file === undefined ? undefined : forBrowser(file);
  }
  const parts = specifier.split("/");
  const name = parts.slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
  const subpath = parts.slice(name.split("/").length).join("/");
  for (let folder = dirname(from); ; folder = dirname(folder)) {
    const linked = join(folder, "node_modules", name);
    if (existsSync(join(linked, "package.json"))) {
      // pnpm links a package, and the packages that it takes are beside its real folder
      const root = realpathSync(linked);
      const manifest = manifestIn(root);
      const { exports } = manifest;
      if (exports !== undefined && exports !== null) {
        const table = typeof exports === "object" && Object.keys(exports).some((key) => key.startsWith(".")) ? (exports as Record<string, Target>) : { ".": exports };
        const target = inTable(table, subpath === "" ? "." : `./${subpath}`);
        const file = target === undefined ? undefined : fileOf(join(root, target));
        return file === undefined ? undefined : forBrowser(file);
      }
      const entry = subpath !== "" ? subpath : typeof manifest.browser === "string" ? manifest.browser : (manifest.module ?? manifest.main ?? "index.js");
      const file = fileOf(join(root, entry));
      return file === undefined ? undefined : forBrowser(file);
    }
    if (dirname(folder) === folder) return undefined;
  }
};

/** The packages that the runner itself gives to a browser. The search does not read them. */
const RUNNER = new Set(["vitest"]);

const nextOf = new Map<string, readonly string[]>();

/** This function gives the specifiers that a file loads. The dynamic imports count for a test file only. */
const loads = (file: string): readonly string[] => {
  const known = nextOf.get(file);
  if (known !== undefined) return known;
  const source = code(readFileSync(file, "utf8"));
  const next = specifiers(source, file.endsWith(".test.ts") ? [...STATIC, LAZY] : STATIC);
  nextOf.set(file, next);
  return next;
};

/** This function gives the files of the package that its entries on npm reach. Each other file of the package is a helper of the tests. */
const shipped = (): ReadonlySet<string> => {
  const targets = Object.values((manifestIn(PACKAGE).exports ?? {}) as Readonly<Record<string, Target>>).map(targetOf);
  const found = new Set(targets.flatMap((file) => (file?.endsWith(".ts") === true ? [resolve(PACKAGE, file)] : [])));
  for (const at of found)
    for (const specifier of specifiers(code(readFileSync(at, "utf8")), [...STATIC, LAZY])) {
      const next = specifier.startsWith(".") ? fileOf(resolve(dirname(at), specifier)) : undefined;
      if (next?.endsWith(".ts") === true) found.add(next);
    }
  return found;
};
let entries: ReadonlySet<string> | undefined;

/** This function gives the first global of Node in a file of the package, or nothing. The code of an entry can take one in a function, because a function can look for it first. */
const globalOf = (file: string): string | undefined => {
  if (!file.startsWith(PACKAGE) || file.includes("node_modules")) return undefined;
  const form = (entries ??= shipped()).has(file) ? AT_LOAD : GLOBAL;
  return form.exec(code(readFileSync(file, "utf8")).replace(/(["'`])(?:\\.|(?!\1)[^\\\n])*\1/g, '""'))?.[1];
};

/** This function gives the nearest cause that keeps a file out of the browser, or nothing. The search is breadth-first. */
export const stopOf = (file: string): Stop | undefined => {
  const from = new Map<string, string | undefined>([[file, undefined]]);
  const pathTo = (at: string): string[] => {
    const path: string[] = [];
    for (let now: string | undefined = at; now !== undefined; now = from.get(now)) path.unshift(now.startsWith(PACKAGE) ? now.slice(PACKAGE.length + 1) : now);
    return path;
  };
  const queue = [file];
  for (const at of queue) {
    const own = globalOf(at);
    if (own !== undefined) return { what: own, path: pathTo(at) };
    for (const specifier of loads(at)) {
      if (ofNode(specifier)) return { what: specifier, path: pathTo(at) };
      if (RUNNER.has(specifier)) continue;
      const next = resolved(specifier, at);
      // a package with no file for a browser stops the gate as a module of Node does
      if (next === undefined) return { what: specifier, path: pathTo(at) };
      if (next === false || !/\.[cm]?[jt]s$/.test(next) || from.has(next)) continue;
      from.set(next, at);
      queue.push(next);
    }
  }
  return undefined;
};

/** This function gives each test file of the package with its stop, in the sequence of the names. */
export const testFiles = (): ReadonlyMap<string, Stop | undefined> => {
  const names = readdirSync(join(PACKAGE, "src"), { recursive: true, encoding: "utf8" })
    .map((name) => `src/${name.replaceAll("\\", "/")}`)
    .filter((name) => name.endsWith(".test.ts"))
    .sort();
  return new Map(names.map((name) => [name, stopOf(join(PACKAGE, name))]));
};

/** This function gives the test files that a browser can operate. */
export const browserFiles = (): string[] => [...testFiles()].flatMap(([name, stop]) => (stop === undefined ? [name] : []));

/** The facts of one entry of the package for a browser. */
export interface EntryFacts {
  /** This is the cause that stops the load of the entry in a browser. An entry with no stop loads in a browser. */
  readonly stop: Stop | undefined;
  /** These modules load only at a call, for example `node:http` at a dial. A browser has none of the modules of Node, thus such a call needs a port of the browser. */
  readonly atCall: readonly string[];
}

/** This function gives the modules outside the package that an entry loads only at a call. The search stays in the files of the package. */
const atCallOf = (entry: string): string[] => {
  const seen = new Set([entry]);
  const found = new Set<string>();
  for (const at of seen) {
    const source = code(readFileSync(at, "utf8"));
    for (const [form, lazy] of [[STATIC, false], [[LAZY, DRIVER], true]] as const)
      for (const specifier of specifiers(source, form)) {
        const next = specifier.startsWith(".") ? fileOf(resolve(dirname(at), specifier)) : undefined;
        if (next?.endsWith(".ts") === true) seen.add(next);
        else if (next === undefined && lazy) found.add(specifier);
      }
  }
  return [...found].sort();
};

/** This function gives each entry of the manifest with its facts, by its name: `.`, `./clock` and so on. */
export const entryFiles = (): ReadonlyMap<string, EntryFacts> =>
  new Map(
    Object.entries((manifestIn(PACKAGE).exports ?? {}) as Readonly<Record<string, Target>>)
      .flatMap(([name, target]): [string, EntryFacts][] => {
        const file = targetOf(target);
        if (file?.endsWith(".ts") !== true) return [];
        const path = resolve(PACKAGE, file);
        return [[name, { stop: stopOf(path), atCall: atCallOf(path) }]];
      })
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );

/** This function gives the entries that a browser can load. */
export const browserEntries = (): string[] => [...entryFiles()].flatMap(([name, { stop }]) => (stop === undefined ? [name] : []));
