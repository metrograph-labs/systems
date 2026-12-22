import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { BuildImage } from "./cell.ts";
import { closureOf } from "./closure.ts";
import { buildOnce, imageProblems, planOf } from "./image.ts";
import { imageSourceSchema } from "./schema.ts";

const NODE = "node:24.21.0-alpine@sha256:ebfe2f90462722a7a4de65e91990e97fe0d401c70e0e762c5b53302f905ec1c1";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
const folderWith = (files: Readonly<Record<string, string>>): string => {
  const root = mkdtempSync(join(tmpdir(), "harness-closure-"));
  folders.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
};

interface Fake {
  readonly manifest?: Readonly<Record<string, unknown>>;
  readonly files?: Readonly<Record<string, string>>;
  /** the packages that this package sees: the name and the key in the store */
  readonly sees?: Readonly<Record<string, string>>;
}

/** This function makes a pnpm workspace: a store with links, one package `app`, and the lockfile at the root. */
const workspaceOf = (store: Readonly<Record<string, Fake>>, app: Readonly<Record<string, string>>, lock?: string): string => {
  const nameOf = (key: string): string => key.slice(0, key.lastIndexOf("@"));
  const folderOf = (key: string): string => `node_modules/.pnpm/${key.replace("/", "+")}/node_modules/${nameOf(key)}`;
  const files: Record<string, string> = { "packages/app/package.json": '{ "name": "app", "private": true }' };
  for (const [key, fake] of Object.entries(store)) {
    const version = key.slice(key.lastIndexOf("@") + 1);
    files[`${folderOf(key)}/package.json`] = JSON.stringify({ name: nameOf(key), version, ...fake.manifest });
    for (const [path, content] of Object.entries(fake.files ?? { "index.js": `// ${key}\n` })) files[`${folderOf(key)}/${path}`] = content;
  }
  files["pnpm-lock.yaml"] = lock ?? `lockfileVersion: '9.0'\n\npackages:\n\n${Object.keys(store).map((key) => `  '${key}':\n    resolution: {}\n`).join("\n")}`;
  const root = folderWith(files);
  const link = (at: string, key: string): void => {
    mkdirSync(dirname(join(root, at)), { recursive: true });
    symlinkSync(join(root, folderOf(key)), join(root, at));
  };
  for (const [key, fake] of Object.entries(store))
    for (const [name, seen] of Object.entries(fake.sees ?? {})) link(`node_modules/.pnpm/${key.replace("/", "+")}/node_modules/${name}`, seen);
  for (const [name, key] of Object.entries(app)) link(`packages/app/node_modules/${name}`, key);
  return root;
};

const STORE = {
  "@scope/proxy@1.2.0": { manifest: { dependencies: { wire: "^2.0.0" }, optionalDependencies: { native: "1.0.0" } }, files: { "build/index.js": "// proxy\n", "target/data.json": "{}" }, sees: { wire: "wire@2.1.0" } },
  "wire@2.1.0": { manifest: { peerDependencies: { base: "*", extra: "*" }, peerDependenciesMeta: { extra: { optional: true } } }, sees: { base: "base@3.0.0" } },
  "base@3.0.0": { manifest: { dependencies: { wire: "^2.0.0" } }, sees: { wire: "wire@2.1.0" } },
  "other@9.0.0": {},
} satisfies Record<string, Fake>;

const IMAGE = { Dockerfile: `FROM ${NODE}\nWORKDIR /app\nCOPY . ./\n`, "package.json": '{ "name": "image", "private": true, "type": "module" }\n', "app.js": 'import "@scope/proxy";\n' };
const build = (context: string, from: string, imports: readonly string[] = ["@scope/proxy"]): BuildImage => ({ kind: "build", name: "caller", context, packages: { from, imports } });
const planned = (source: BuildImage) => {
  const plan = planOf(source);
  if (plan.kind !== "build") throw new Error("not a build");
  return plan;
};

describe("the packages of a build", () => {
  it("takes each package that the imports need from the install, and puts it at node_modules of the context", async () => {
    const root = workspaceOf(STORE, { "@scope/proxy": "@scope/proxy@1.2.0", other: "other@9.0.0" });
    const plan = planned(build(folderWith(IMAGE), join(root, "packages/app")));
    // the optional dependency, the optional peer and the package that no import needs are not in the image
    expect(plan.files.map(({ at }) => at)).toEqual([
      "Dockerfile",
      "app.js",
      "package.json",
      "pnpm-lock.yaml",
      "node_modules/@scope/proxy/build/index.js",
      "node_modules/@scope/proxy/package.json",
      "node_modules/@scope/proxy/target/data.json",
      "node_modules/base/index.js",
      "node_modules/base/package.json",
      "node_modules/wire/index.js",
      "node_modules/wire/package.json",
    ]);
    expect(plan.record.versions).toEqual({ "@scope/proxy": "1.2.0", base: "3.0.0", wire: "2.1.0" });
    expect(Object.keys(plan.record.locks)).toEqual(["pnpm-lock.yaml"]);
    // the builder gets the files as files, with no link to the store
    const seen: string[] = [];
    await buildOnce(plan, async (context) => {
      seen.push(...readdirSync(join(context, "node_modules")).sort(), readFileSync(join(context, "node_modules/@scope/proxy/build/index.js"), "utf8"));
    }, []);
    expect(seen).toEqual(["@scope", "base", "wire", "// proxy\n"]);
  });

  it("gives a new tag when a file of a package changes, and the same tag from a second install", () => {
    const context = folderWith(IMAGE);
    const app = { "@scope/proxy": "@scope/proxy@1.2.0" };
    const tagOf = (store: Readonly<Record<string, Fake>>) => planned(build(context, join(workspaceOf(store, app), "packages/app"))).tag;
    const tag = tagOf(STORE);
    expect(tagOf(STORE)).toBe(tag);
    expect(tagOf({ ...STORE, "base@3.0.0": { ...STORE["base@3.0.0"], files: { "index.js": "// changed\n" } } })).not.toBe(tag);
    // a build with no packages keeps its tag of before: the context has no node_modules
    const locked = folderWith({ ...IMAGE, "npm-lock.json": '{ "lockfileVersion": 3 }' });
    expect(planned({ kind: "build", name: "caller", context: locked }).files.map(({ at }) => at)).toEqual(["Dockerfile", "app.js", "npm-lock.json", "package.json"]);
  });

  it("refuses two versions of one name, and names the packages that need them", () => {
    const store = { ...STORE, "wire@1.0.0": {}, "base@3.0.0": { manifest: { dependencies: { wire: "^1.0.0" } }, sees: { wire: "wire@1.0.0" } } };
    const root = workspaceOf(store, { "@scope/proxy": "@scope/proxy@1.2.0" });
    expect(() => planOf(build(folderWith(IMAGE), join(root, "packages/app")))).toThrow(
      "the build caller: @scope/proxy needs wire 2.1.0, and base needs wire 1.0.0: an image holds one version of each package",
    );
  });

  it("refuses an install that is not the install of its lockfile", () => {
    const app = { "@scope/proxy": "@scope/proxy@1.2.0" };
    const plan = (lock: string) => planOf(build(folderWith(IMAGE), join(workspaceOf(STORE, app, lock), "packages/app")));
    const lock = "packages:\n\n  '@scope/proxy@1.2.0':\n\n  wire@2.2.0:\n\n  base@3.0.0(wire@2.2.0):\n";
    expect(() => plan(lock)).toThrow("the lockfile does not hold wire@2.1.0: install the workspace again");
    // a package from a URL has no version in its key
    expect(() => plan(lock.replace("wire@2.2.0:", "wire@https://codeload.example/wire.tgz:"))).not.toThrow();
    const none = workspaceOf(STORE, app);
    rmSync(join(none, "pnpm-lock.yaml"));
    expect(() => planOf(build(folderWith(IMAGE), join(none, "packages/app")))).toThrow("the install of the packages has no lockfile");
  });

  it("refuses a package that a copy of its folder does not start", () => {
    const from = (fake: Fake) => join(workspaceOf({ "lib@1.0.0": fake }, { lib: "lib@1.0.0" }), "packages/app");
    expect(() => closureOf(["lib"], from({ manifest: { main: "./src/index.ts" } }))).toThrow("the package lib starts at ./src/index.ts, and Node.js strips no types under node_modules");
    expect(() => closureOf(["lib"], from({ manifest: { exports: { ".": "./src/index.ts" } } }))).toThrow(/strips no types/);
    expect(() => closureOf(["lib"], from({ manifest: { bundleDependencies: ["inner"] } }))).toThrow("the package lib bundles packages of its own");
    expect(() => closureOf(["lib"], from({ manifest: { dependencies: { gone: "1.0.0" } } }))).toThrow("lib needs the package gone, and the install does not have it");
    expect(() => closureOf(["missing"], from({}))).toThrow("the build needs the package missing");
  });

  it("refuses a .dockerignore that keeps the packages out of the image", () => {
    const from = join(workspaceOf(STORE, { "@scope/proxy": "@scope/proxy@1.2.0" }), "packages/app");
    for (const line of ["node_modules", "**/node_modules", "/node_modules/", "node_modules/**"])
      expect(() => planOf(build(folderWith({ ...IMAGE, ".dockerignore": `*.md\n${line}\n` }), from)), line).toThrow(/the .dockerignore keeps node_modules out/);
    expect(() => planOf(build(folderWith({ ...IMAGE, ".dockerignore": "docs\n!node_modules\n" }), from))).not.toThrow();
  });

  it("reads the real install of this workspace", () => {
    // this package installs semver from the lockfile at the root of the repository
    const from = fileURLToPath(new URL("..", import.meta.url));
    const plan = planned(build(folderWith(IMAGE), from, ["semver"]));
    const { version } = JSON.parse(readFileSync(join(from, "node_modules/semver/package.json"), "utf8")) as { version: string };
    expect(plan.record.versions).toEqual({ semver: version });
    expect(plan.files.some(({ at }) => at === "node_modules/semver/functions/satisfies.js")).toBe(true);
  });

  it("gives the problems of the packages as data, and accepts them as JSON", () => {
    expect(imageProblems(build("context", "", []))).toEqual(["the packages of the build name no folder", "the packages of the build name no import"]);
    expect(imageProblems(build("context", ".", ["../outside"]))).toEqual(["../outside is not the name of a package"]);
    expect(imageSourceSchema.safeParse(build("context", "packages/app")).success).toBe(true);
    expect(imageSourceSchema.safeParse(build("context", "packages/app", ["a/b/c"])).success).toBe(false);
  });
});
