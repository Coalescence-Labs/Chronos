import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { BranchStatusPanel } from "@/components/repo/BranchStatusPanel";
import { applyGlance, type RepoHistory } from "@/lib/graph";
import { branchStatus } from "@/lib/graph/branch-status";
import { commit } from "./fixtures/history";

const NOW = Date.parse("2026-06-01T12:00:00Z");
const exact = (count: number) => ({ count, kind: "exact" });
const lowerBound = (count: number) => ({ count, kind: "lower-bound" });

const divergent: RepoHistory = {
  commits: [
    commit("default", ["base"], 0),
    commit("feature", ["side"], 1, "grace"),
    commit("side", ["base"], 2),
    commit("base", [], 3),
  ],
  refs: [
    { name: "feature/work", type: "branch", sha: "feature" },
    { name: "main", type: "branch", sha: "default" },
  ],
};

describe("branch status", () => {
  test("counts diverged histories and identical tips", () => {
    const { branches } = branchStatus({
      ...divergent,
      refs: [...divergent.refs, { name: "alias", type: "branch", sha: "default" }],
    }, NOW);
    expect(branches.find(({ name }) => name === "feature/work")).toMatchObject({
      ahead: exact(2),
      behind: exact(1),
      merged: false,
    });
    expect(branches.find(({ name }) => name === "alias")).toMatchObject({
      ahead: exact(0),
      behind: exact(0),
      merged: true,
    });
  });

  test("agrees with Glance about a tip reachable through a merge side", () => {
    const history: RepoHistory = {
      ...divergent,
      commits: [
        commit("merge", ["base", "feature"], 0),
        ...divergent.commits.slice(1),
      ],
      refs: [
        divergent.refs[0]!,
        { name: "stable", type: "branch", sha: "merge" },
      ],
    };
    const { branches } = branchStatus(history, NOW, "stable");
    expect(branches[1]).toMatchObject({
      ahead: exact(0),
      behind: exact(1),
      merged: true,
    });
    const glance = applyGlance(history, {
      hideMergedIntoDefault: true,
      collapseMergedIntoNonDefault: false,
    }, "stable");
    expect(glance.history.commits.some(({ sha }) => sha === "feature")).toBe(false);
  });

  test("bounds incomplete histories and proves a merge above their shared boundary", () => {
    const history: RepoHistory = {
      ...divergent,
      commits: [
        commit("default", [], 0),
        commit("feature", ["missing-base"], 1),
      ],
    };
    expect(branchStatus(history, NOW).branches[1]).toMatchObject({
      ahead: lowerBound(2),
      behind: null,
      merged: false,
    });

    history.commits[0] = commit("default", ["feature"], 0);
    expect(branchStatus(history, NOW).branches[1]).toMatchObject({
      ahead: exact(0),
      behind: exact(1),
      merged: true,
    });
  });

  test("reports unknown when both partial walks might contain apparently exclusive commits", () => {
    const history: RepoHistory = {
      ...divergent,
      commits: [
        commit("default", ["missing-from-default"], 0),
        commit("feature", ["missing-from-feature"], 1),
      ],
    };
    expect(branchStatus(history, NOW).branches[1]).toMatchObject({
      ahead: null,
      behind: null,
      merged: null,
    });
  });

  test("isolates divergence above a shared shallow boundary", () => {
    const history: RepoHistory = {
      ...divergent,
      commits: [...divergent.commits.slice(0, -1), commit("base", ["missing"], 3)],
    };
    expect(branchStatus(history, NOW).branches[1]).toMatchObject({
      ahead: exact(2),
      behind: exact(1),
      merged: false,
    });

    history.commits = [commit("default", ["missing"], 0), commit("feature", ["missing"], 1)];
    expect(branchStatus(history, NOW).branches[1]).toMatchObject({
      ahead: lowerBound(1),
      behind: lowerBound(1),
      merged: false,
    });
  });

  test("uses HEAD when the API default ref is missing and never promotes main", () => {
    const history: RepoHistory = {
      ...divergent,
      refs: [
        { name: "HEAD", type: "head", sha: "feature" },
        { name: "main", type: "branch", sha: "default" },
      ],
    };
    const result = branchStatus(history, NOW, "stable");
    expect(result.defaultName).toBe("stable");
    expect(result.branches).toHaveLength(1);
    expect(result.branches[0]).toMatchObject({
      isDefault: false,
      ahead: exact(1),
      behind: exact(2),
    });
  });

  test("lists loaded branch refs once with default, integration, activity, and unknown ordering", () => {
    const history: RepoHistory = {
      ...divergent,
      commits: [
        ...divergent.commits,
        commit("old", [], 31 * 24 * 60),
      ],
      refs: [
        { name: "unloaded", type: "branch", sha: "future" },
        { name: "development", type: "branch", sha: "old" },
        { name: "maintenance", type: "branch", sha: "old" },
        ...divergent.refs,
        { name: "feature/work", type: "branch", sha: "feature" },
        { name: "latest", type: "tag", sha: "default" },
      ],
    };
    const { branches } = branchStatus(history, NOW);
    expect(branches.map(({ name }) => name)).toEqual([
      "main", "development", "feature/work", "maintenance", "unloaded",
    ]);
    expect(branches.filter(({ stale }) => stale).map(({ name }) => name)).toEqual([
      "development", "maintenance",
    ]);
    expect(branches.at(-1)?.tip).toBeUndefined();
  });
});

test("branch panel distinguishes loaded inventory from unloaded tips", () => {
  const history: RepoHistory = {
    ...divergent,
    refs: [...divergent.refs, { name: "unloaded", type: "branch", sha: "future" }],
  };
  const html = renderToStaticMarkup(
    <BranchStatusPanel id="branches" open history={history} coverageIncomplete onJump={() => {}} onClose={() => {}} />,
  );
  expect(html).toContain('id="branches"');
  expect(html).toContain('aria-label="Trace feature/work"');
  expect(html).toContain('aria-label="Close branches"');
  expect(html).toContain("2 ahead");
  expect(html).toContain("Showing loaded branches.");
  expect(html).toContain("Tip not loaded");
  expect(html).not.toContain('aria-label="Trace unloaded"');
});
