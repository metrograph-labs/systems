import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Move } from "./moves.ts";
import { bodyOf, branchOf, MOVED, openRefresh, titleOf, type OpenInputs } from "./open-refresh.ts";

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
const toolsOf = ({ changed = " M packages/site/src/lib/stamps.ts\n", open = "" } = {}) => {
  const calls: string[] = [];
  return {
    calls,
    git: (args: readonly string[]): string => {
      calls.push(`git ${args.join(" ")}`);
      return args[0] === "status" ? changed : "";
    },
    gh: (args: readonly string[]): string => {
      calls.push(`gh ${args.slice(0, 2).join(" ")}`);
      if (args[0] === "api") return "42\n";
      if (args[1] === "list") return open;
      return args[1] === "create" ? "https://github.com/owner/name/pull/9\n" : "";
    },
    move: () => MOVES,
  };
};

describe("the pull request of a refresh", () => {
  it("commits the moved pages on the branch of the run and opens the pull request", () => {
    const tools = toolsOf();
    expect(openRefresh(INPUTS, tools)).toEqual({ action: "opened", line: "The job opened https://github.com/owner/name/pull/9." });
    expect(tools.calls).toEqual([
      `git status --porcelain -- ${MOVED}`,
      "gh api users/robot[bot]",
      "git config user.name robot[bot]",
      "git config user.email 42+robot[bot]@users.noreply.github.com",
      "git switch -C refresh/refresh-2-77",
      `git add -- ${MOVED}`,
      "git commit -m data(site): fresh runs of pg",
      "gh auth setup-git",
      "git push --force origin HEAD:refs/heads/refresh/refresh-2-77",
      "gh pr list",
      "gh pr create",
    ]);
  });

  it("updates the open pull request at a second attempt of the run", () => {
    const tools = toolsOf({ open: "9\n" });
    expect(openRefresh(INPUTS, tools).action).toBe("updated");
    expect(tools.calls.at(-1)).toBe("gh pr edit");
  });

  it("does not merge, because a person reads the report first", () => {
    const tools = toolsOf();
    openRefresh(INPUTS, tools);
    expect(tools.calls.filter((call) => call.includes("merge"))).toEqual([]);
  });

  it("opens nothing when no page moved", () => {
    const tools = toolsOf({ changed: "" });
    expect(openRefresh(INPUTS, tools).action).toBe("none");
    expect(tools.calls).toHaveLength(1);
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
