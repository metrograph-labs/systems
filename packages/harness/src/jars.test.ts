import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { buildOnce, planOf, shippedSource } from "./image.ts";
import { jarsOf, stageJars } from "./jars.ts";

const IMAGES = fileURLToPath(new URL("../image", import.meta.url));
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
const folder = (): string => {
  const made = mkdtempSync(join(tmpdir(), "harness-jars-"));
  folders.push(made);
  return made;
};

describe("the jars of a build", () => {
  it("reads the lists of a context, and puts each jar beside its list", () => {
    const list = `${sha("a")}  a-1.0.jar\n${sha("b")}  ../b-1.0.jar\nno jar\n`;
    expect(jarsOf([{ at: "harness/image/x/jars.sha256", content: list }, { at: "harness/image/x/notes.txt", content: `${sha("c")}  c-1.jar` }])).toEqual([
      { name: "a-1.0.jar", sha256: sha("a"), at: "harness/image/x/a-1.0.jar" },
    ]);
  });

  it("stages only the jars whose bytes have the SHA-256 of the list", () => {
    const cache = folder();
    const context = folder();
    writeFileSync(join(cache, "good-1.jar"), "good");
    writeFileSync(join(cache, "changed-1.jar"), "other bytes");
    const jar = (name: string, text: string) => ({ name, sha256: sha(text), at: `x/${name}` });
    expect(stageJars(context, [jar("good-1.jar", "good"), jar("changed-1.jar", "changed"), jar("gone-1.jar", "gone")], cache)).toEqual({
      cached: ["good-1.jar"],
      missing: ["changed-1.jar", "gone-1.jar"],
    });
    expect(readdirSync(join(context, "x"))).toEqual(["good-1.jar"]);
  });

  it("gives the build of an image the jars of the folder, and its tag does not change", async () => {
    const cache = folder();
    const root = folder();
    writeFileSync(join(root, "Dockerfile"), "FROM scratch\n");
    writeFileSync(join(root, "jars.sha256"), `${sha("one")}  one-1.jar\n`);
    writeFileSync(join(cache, "one-1.jar"), "one");
    const plan = planOf({ kind: "build", name: "with-jars", context: root });
    if (plan.kind !== "build") throw new Error("a build context is a build");
    let staged: string[] = [];
    const tag = await buildOnce(plan, async (context) => void (staged = readdirSync(context, { recursive: true }).map(String)), [], cache);
    expect(tag).toBe(plan.tag);
    expect(new Set(staged)).toEqual(new Set(["Dockerfile", "one-1.jar", "jars.sha256"]));
  });
});

describe("the workflow Cells", () => {
  it("fills the folder of the jars in each job that builds an image, before its first build", () => {
    const workflow = readFileSync(new URL("../../../.github/workflows/cells.yml", import.meta.url), "utf8");
    const jobs = workflow.slice(workflow.indexOf("\njobs:\n")).split(/\n(?= {2}[a-z-]+:\n)/);
    // the lab test and the cells build the images of the harness
    const builders = [/^ {2}probe:/, /^ {2}cells:/].map((name) => jobs.find((job) => name.test(job)) ?? "");
    const first = ["name: The harness's lab test", "name: The runner, beside the records"];
    builders.forEach((job, index) => {
      const cache = job.indexOf("uses: ./.github/actions/jar-cache");
      expect(cache, first[index]).toBeGreaterThan(job.indexOf("actions/pnpm-install@"));
      expect(cache, first[index]).toBeLessThan(job.indexOf(first[index]!));
    });
  });
});

/**
 * This function runs the step of a Dockerfile that gets the jars, in a shell of this machine. The network is a false `wget`
 * that writes each URL to a file, and it answers as Maven Central does in a burst: with a failure. The false `sleep` does
 * not wait.
 */
const fetchStep = (image: string, jars: Readonly<Record<string, string>>): { readonly ok: boolean; readonly asked: string[] } => {
  const dockerfile = readFileSync(join(IMAGES, image, "Dockerfile"), "utf8");
  const step = /^RUN (get\(\)[\s\S]*?sha256sum -c jars\.sha256)$/m.exec(dockerfile)?.[1];
  if (step === undefined) throw new Error(`the Dockerfile of ${image} has no step that gets the jars`);
  const work = folder();
  const bin = folder();
  const log = join(bin, "asked");
  const program = (name: string, text: string): void => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${text}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  program("wget", `echo "$2" >> "${log}"; exit 1`);
  program("sleep", "exit 0");
  // the list of the test pins the bytes of the test: the real jars are not in the repository
  const names = [...readFileSync(join(IMAGES, image, "jars.sha256"), "utf8").matchAll(/ {2}(\S+)$/gm)].map((match) => match[1]!);
  writeFileSync(join(work, "jars.sha256"), names.map((name) => `${sha(name)}  ${name}\n`).join(""));
  for (const [name, text] of Object.entries(jars)) writeFileSync(join(work, name), text);
  let ok = true;
  try {
    execFileSync("sh", ["-c", step], { cwd: work, env: { ...process.env, PATH: `${bin}${delimiter}${process.env["PATH"]}` }, stdio: "ignore" });
  } catch {
    ok = false;
  }
  return { ok, asked: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [] };
};
const jarNames = (image: string): string[] => jarsOf([{ at: "jars.sha256", content: readFileSync(join(IMAGES, image, "jars.sha256")) }]).map((jar) => jar.name);

// the step runs in the shell of an image, and Windows has none
describe.skipIf(process.platform === "win32").each(["hikari", "kafka"])("the Dockerfile of %s", (image) => {
  it("asks the network for nothing when the context has each jar", () => {
    expect(fetchStep(image, Object.fromEntries(jarNames(image).map((name) => [name, name])))).toEqual({ ok: true, asked: [] });
  });

  it("asks the network for a jar that is not in the context, five times on each mirror, and then fails", () => {
    const [first, ...others] = jarNames(image);
    const run = fetchStep(image, Object.fromEntries(others.map((name) => [name, name])));
    expect(run.ok).toBe(false);
    expect(run.asked).toHaveLength(10);
    expect(run.asked.every((url) => url.endsWith(`/${first}`))).toBe(true);
  });

  it("does not use a jar with other bytes", () => {
    const names = jarNames(image);
    const run = fetchStep(image, Object.fromEntries(names.map((name, index) => [name, index === 0 ? "other bytes" : name])));
    expect(run.ok).toBe(false);
    expect(run.asked[0]).toMatch(new RegExp(`/${names[0]!.replaceAll(".", "\\.")}$`));
  });

  // Docker reads the folder before a pattern, and it fails when the context has no such folder
  it("copies its jars from a folder that the context of a cold cache has", () => {
    const plan = planOf(shippedSource(image as "hikari" | "kafka"));
    if (plan.kind !== "build") throw new Error("a shipped image is a build");
    const folders = new Set(plan.files.map(({ at }) => posix.dirname(at)));
    const patterns = [...readFileSync(join(IMAGES, image, "Dockerfile"), "utf8").matchAll(/^COPY (?!--from)(.+) \S+$/gm)].flatMap((match) => match[1]!.split(" ").filter((source) => source.includes("*")));
    expect(patterns).toHaveLength(1);
    for (const pattern of patterns) expect(folders).toContain(posix.dirname(pattern));
    for (const { at } of jarsOf([{ at: `harness/image/${image}/jars.sha256`, content: readFileSync(join(IMAGES, image, "jars.sha256")) }])) expect(posix.dirname(at)).toBe(posix.dirname(patterns[0]!));
  });

  it("has the stage that writes the jars for the cache, and its stages keep the pinned bases", () => {
    expect(readFileSync(join(IMAGES, image, "Dockerfile"), "utf8")).toContain("FROM scratch AS jars\nCOPY --from=fetch /build/*.jar /\n");
    const plan = planOf(shippedSource(image as "hikari" | "kafka"));
    expect(plan.kind === "build" ? plan.record.bases.every((base) => base.includes("@sha256:")) : false).toBe(true);
  });
});
