import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { moveCopies, type Move } from "./moves.ts";
import { COST } from "./measured-seconds.ts";
import { annotationOf, bodyOf, branchOf, DERIVE, measureIn, MOVED, openRefresh, PATHS, summaryOf, titleOf, type OpenInputs } from "./open-refresh.ts";

const INPUTS: OpenInputs = { selection: "refresh-2", repository: "owner/name", runId: "77", appSlug: "robot" };
const MOVES: readonly Move[] = [
  {
    copy: { name: "pg-2027-01-06.json", series: "pg", date: "2027-01-06" },
    from: "pg-2026-12-07.json",
    files: ["src/lib/stamps.ts"],
    page: "src/content/docs/results/pg.mdx",
    review: [],
    turns: [{ cell: "T10.defaults.29", from: "fails", to: "holds" }],
  },
];

/** These tools record each start of a program, and they give the text that git and gh give. */
const toolsOf = ({ changed = " M packages/site/src/lib/stamps.ts\n", open = "", faults = [] as readonly string[], measured = [] as readonly string[] } = {}) => {
  const calls: string[] = [];
  return {
    calls,
    check: (): readonly string[] => {
      calls.push("check");
      return faults;
    },
    git: (args: readonly string[]): string => {
      calls.push(`git ${args.join(" ")}`);
      return args[0] === "status" ? changed : "";
    },
    gh: (args: readonly string[]): string => {
      calls.push(`gh ${args.slice(0, args[1] === "create" ? 3 : 2).join(" ")}`);
      if (args[0] === "api") return "42\n";
      if (args[1] === "list") return open;
      return args[1] === "create" ? "https://github.com/owner/name/pull/9\n" : "";
    },
    move: () => {
      calls.push("move");
      return MOVES;
    },
    derive: (): void => void calls.push("derive"),
    measure: (): readonly string[] => {
      calls.push("measure");
      return measured;
    },
  };
};

describe("the pull request of a refresh", () => {
  it("commits the moved pages on the branch of the run and opens a draft pull request", () => {
    const tools = toolsOf();
    expect(openRefresh(INPUTS, tools)).toEqual({ action: "opened", line: "The job opened https://github.com/owner/name/pull/9." });
    expect(tools.calls).toEqual([
      "check",
      "git fetch --depth 1 origin main",
      "git switch --discard-changes -C refresh/refresh-2-77 FETCH_HEAD",
      "move",
      "derive",
      "measure",
      `git status --porcelain -- ${PATHS.join(" ")}`,
      "gh api users/robot[bot]",
      "git config user.name robot[bot]",
      "git config user.email 42+robot[bot]@users.noreply.github.com",
      `git add -- ${PATHS.join(" ")}`,
      "git commit -m data(site): fresh runs of pg",
      "gh auth setup-git",
      "git push --force origin HEAD:refs/heads/refresh/refresh-2-77",
      "gh pr list",
      "gh pr create --draft",
    ]);
  });

  it("starts the branch at the newest main, thus the push gives no workflow file again", () => {
    // on 2026-12-24 main got a new cells.yml in the 7 hours of a round, and GitHub refused the push of the old one
    const folder = mkdtempSync(join(tmpdir(), "open-refresh-"));
    const [origin, person, runner] = ["origin.git", "person", "runner"].map((name) => join(folder, name)) as [string, string, string];
    const gitIn = (cwd: string) => (args: readonly string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: "pipe" });
    const write = (at: string, path: string, text: string): void => {
      mkdirSync(dirname(join(at, path)), { recursive: true });
      writeFileSync(join(at, path), text);
    };
    try {
      gitIn(folder)(["init", "--quiet", "--bare", "--initial-branch=main", origin]);
      gitIn(folder)(["clone", "--quiet", origin, person]);
      const commit = (message: string): void => {
        for (const args of [["add", "-A"], ["commit", "--quiet", "-m", message], ["push", "--quiet", "origin", "HEAD:refs/heads/main"]]) gitIn(person)(args);
      };
      write(person, ".github/workflows/cells.yml", "old\n");
      write(person, `${MOVED}/page.ts`, "pg-2026-12-07.json\n");
      write(person, COST, "an estimate\n");
      commit("first");
      gitIn(folder)(["clone", "--quiet", "--depth", "1", `file://${origin}`, runner]);
      write(person, ".github/workflows/cells.yml", "new\n");
      commit("a new workflow while the round operates");
      // the exporter wrote its copy into the tree of the runner before the script
      write(runner, `${MOVED}/data/pg-2026-12-24.json`, "{}\n");
      write(runner, `${MOVED}/page.ts`, "a text of the old main\n");

      const { check, gh, derive } = toolsOf();
      const measure = (): readonly string[] => {
        write(runner, COST, "the seconds of the round\n");
        return [];
      };
      const move = (): readonly Move[] => {
        expect(readFileSync(join(runner, MOVED, "page.ts"), "utf8")).toBe("pg-2026-12-07.json\n");
        write(runner, `${MOVED}/page.ts`, "pg-2026-12-24.json\n");
        return MOVES;
      };
      expect(openRefresh(INPUTS, { check, git: gitIn(runner), gh, move, derive, measure }).action).toBe("opened");
      const changed = gitIn(origin)(["diff", "--name-only", "main", branchOf(INPUTS)]).trim().split("\n");
      expect(changed).toEqual([COST, `${MOVED}/data/pg-2026-12-24.json`, `${MOVED}/page.ts`]);
      expect(gitIn(origin)(["rev-parse", `${branchOf(INPUTS)}^`])).toBe(gitIn(origin)(["rev-parse", "main"]));
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("writes the cells of the atlas from the copies of the site, as the site has them", () => {
    // on 2026-12-26 two rounds moved their pages and not the atlas, and each pull request was red on that file
    const folder = mkdtempSync(join(tmpdir(), "atlas-cells-"));
    const root = fileURLToPath(new URL("../../..", import.meta.url));
    try {
      const out = join(folder, "cells.json");
      execFileSync("pnpm", ["exec", "tsx", DERIVE, out], { cwd: root, stdio: "pipe" });
      expect(readFileSync(out, "utf8") === readFileSync(join(root, MOVED, "atlas/cells.json"), "utf8")).toBe(true);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }, 30_000);

  it("names each cell that the round measured for the first time in the text of the request", () => {
    const line = "CAL stage 0, scaled keepalive ×1: 612 s (the estimate was 750 s)";
    const bodies: string[] = [];
    const tools = toolsOf({ measured: [line] });
    const gh = (args: readonly string[]): string => {
      if (args[1] === "create") bodies.push(args.at(-1) ?? "");
      return tools.gh(args);
    };
    openRefresh(INPUTS, { ...tools, gh });
    expect(bodies[0]).toContain(`This round measured them:\n\n- ${line}\n`);
    expect(bodyOf(INPUTS, MOVES)).not.toContain("This round measured them");
  });

  it("opens the pull request of good copies when the seconds do not move, and its text names the failure", () => {
    const bodies: string[] = [];
    const tools = toolsOf();
    const gh = (args: readonly string[]): string => {
      if (args[1] === "create") bodies.push(args.at(-1) ?? "");
      return tools.gh(args);
    };
    const measure = (): never => {
      throw new Error("the page has no row\nat a line");
    };
    expect(openRefresh(INPUTS, { ...tools, gh, measure }).action).toBe("opened");
    expect(bodies[0]).toContain("keep their estimates: the page has no row. The log of the job");
  });

  it("starts the real script of the seconds, which changes nothing for copies with no seconds", () => {
    const folder = mkdtempSync(join(tmpdir(), "no-seconds-"));
    try {
      // a wrong word for the step exits with 2, and then the start throws
      expect(measureIn(folder)).toEqual([]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }, 30_000);

  it("updates the open pull request at a second attempt of the run", () => {
    const tools = toolsOf({ open: "9\n" });
    expect(openRefresh(INPUTS, tools).action).toBe("updated");
    expect(tools.calls.at(-1)).toBe("gh pr edit");
  });

  it("opens nothing for a round that is not whole: it starts no git and no gh, and it names each fault", () => {
    const fault = 'pg-2027-01-06.json: the cell "T10.defaults.29 a drain of 100% of the pool" is missing';
    const tools = toolsOf({ faults: [fault] });
    const line = "The copies of refresh-2 are not a whole round, thus the job opens no pull request.";
    expect(openRefresh(INPUTS, tools)).toEqual({ action: "refused", line, faults: [fault] });
    expect(tools.calls).toEqual(["check"]);
    expect(summaryOf(line, [fault])).toBe(`${line}\n\n- ${fault}\n`);
    expect(summaryOf("The job opened it.", [])).toBe("The job opened it.\n");
    // one line for each annotation: a new line in it ends the command of the workflow
    expect(annotationOf(["a 100%", "b"])).toBe("::error title=The round is not whole::a 100%25%0Ab");
  });

  it("moves the page of a recorded round to its copy, and the text of the request has the changed decisions", () => {
    // the artifact of the run 51831065001: round 2 is the study of PostgreSQL
    const [old, fresh] = ["pg-2026-12-07.json", "pg-2026-12-26.json"];
    const page = "src/content/docs/results/pg.mdx";
    const folder = mkdtempSync(join(tmpdir(), "open-refresh-copy-"));
    const siteOf = (path: string): string => fileURLToPath(new URL(`../${path}`, import.meta.url));
    const put = (path: string, text: string): void => {
      mkdirSync(dirname(join(folder, path)), { recursive: true });
      writeFileSync(join(folder, path), text);
    };
    try {
      for (const path of [page, `src/data/${old}`]) put(`site/${path}`, readFileSync(siteOf(path), "utf8"));
      put("site/src/lib/figures.ts", `import pg from "../data/${old}";\n`);
      put(`copies/${fresh}`, readFileSync(siteOf(`src/data/${fresh}`), "utf8"));
      const bodies: string[] = [];
      const tools = toolsOf();
      const gh = (args: readonly string[]): string => {
        if (args[1] === "create") bodies.push(args.at(-1) ?? "");
        return tools.gh(args);
      };
      const move = (): readonly Move[] => moveCopies(join(folder, "site"), join(folder, "copies"), { pg: page });
      expect(openRefresh(INPUTS, { ...tools, gh, move }).action).toBe("opened");
      expect(readFileSync(join(folder, "site/src/lib/figures.ts"), "utf8")).toBe(`import pg from "../data/${fresh}";\n`);
      expect(readFileSync(join(folder, "site/src/data", fresh), "utf8")).toBe(readFileSync(siteOf(`src/data/${fresh}`), "utf8"));
      // the page reads its numbers from the copy, thus its text does not change
      expect(readFileSync(join(folder, "site", page), "utf8")).toBe(readFileSync(siteOf(page), "utf8"));
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toContain(`| \`${fresh}\` | \`${old}\` | 1 |`);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("does not merge, because a person reads the report first", () => {
    const tools = toolsOf();
    openRefresh(INPUTS, tools);
    expect(tools.calls.filter((call) => call.includes("merge"))).toEqual([]);
  });

  it("opens nothing when no page moved", () => {
    const tools = toolsOf({ changed: "" });
    expect(openRefresh(INPUTS, tools).action).toBe("none");
    expect(tools.calls.filter((call) => /commit|push|gh /.test(call))).toEqual([]);
  });

  it("refuses a selection or a run that is not one, before it moves a page", () => {
    for (const selection of ["night", "refresh-2; true", "refresh-../main", ""]) expect(() => branchOf({ ...INPUTS, selection })).toThrow("is not the selection of a refresh");
    expect(() => branchOf({ ...INPUTS, runId: "main" })).toThrow("is not the ID of a run");
  });

  it("gives the report of the moves to the person who reads the pull request", () => {
    expect(titleOf(MOVES)).toBe("data(site): fresh runs of pg");
    const body = bodyOf(INPUTS, MOVES);
    expect(body).toContain("https://github.com/owner/name/actions/runs/77");
    expect(body).toContain("- pg: `T10.defaults.29`: fails → holds");
  });
});

describe("the jobs that open the pull request", () => {
  const jobOf = (workflow: string): string => {
    const text = readFileSync(new URL(`../../../.github/workflows/${workflow}`, import.meta.url), "utf8");
    return /\n  export:\n[\s\S]*?(?=\n  [a-z-]+:\n)/.exec(text)?.[0] ?? "";
  };

  it.each(["cells.yml", "kind.yml"])("write the copies, and then open the pull request on main with the token of the version App: %s", (workflow) => {
    const job = jobOf(workflow);
    const at = (text: string): number => job.indexOf(text);
    expect(at("packages/site/scripts/refresh.ts")).toBeGreaterThan(0);
    expect(at("name: refresh\n")).toBeGreaterThan(at("packages/site/scripts/refresh.ts"));
    expect(at('packages/site/scripts/open-refresh.ts "$SELECTION" "$RUNNER_TEMP/copies"')).toBeGreaterThan(at("name: refresh\n"));
    // a pull request of the token of the workflow starts no checks, and a run of a branch moves no page of main
    expect(job).toContain("github.ref == 'refs/heads/main' && vars.VERSION_PR_APP_ID != ''");
    expect(job).toContain("GH_TOKEN: ${{ steps.app.outputs.token }}");
    expect(job).toContain("steps.app.outcome == 'success'");
  });
});
