import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { BranchStatusList } from "@/components/repo/BranchStatusList";
import { applyGlance, type RepoHistory } from "@/lib/graph";
import { branchStatus, describeDeltas, indexBranchComparison } from "@/lib/graph/branch-status";
import { commit, linear } from "./fixtures/history";

const NOW = Date.parse("2026-06-01T12:00:00Z");
const exact = (count: number) => ({ count, kind: "exact" as const });
const lowerBound = (count: number) => ({ count, kind: "lower-bound" as const });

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
      ahead: exact(1),
      behind: exact(1),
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

test("branch panel shows ancestors and diverged branches with shared history", () => {
  const history: RepoHistory = {
    commits: [commit("feature", ["older"], 0), commit("default", ["older"], 1), commit("older", [], 2), commit("separate", [], 3)],
    refs: [
      ...divergent.refs,
      { name: "unloaded", type: "branch", sha: "future" },
      { name: "alias", type: "branch", sha: "default" },
      { name: "old", type: "branch", sha: "older" },
      { name: "unrelated", type: "branch", sha: "separate" },
    ],
  };
  const html = renderToStaticMarkup(
    <BranchStatusList history={history} coverageIncomplete onJump={() => {}} />,
  );
  expect(html).toContain('aria-label="Trace feature/work"');
  expect(html).toContain("1 ahead");
  expect(html).toContain("1 behind");
  expect(html).toContain("Showing loaded branches.");
  expect(html).toContain('aria-label="Compare with main"');
  expect(html).toContain('aria-label="Trace old"');
  expect(html).not.toContain('aria-label="Trace unloaded"');
  expect(html).not.toContain('aria-label="Trace alias"');
  expect(html).not.toContain('aria-label="Trace unrelated"');
});

test("lineage comparisons follow merge parents and keep incomplete counts honest", () => {
  const history: RepoHistory = {
    commits: [commit("child", ["merge"], 0), commit("merge", ["side", "base"], 1), commit("side", ["outside"], 2), commit("base", ["gap"], 3)],
    refs: [
      { name: "main", type: "branch", sha: "base" },
      { name: "feature/after-merge", type: "branch", sha: "child" },
      { name: "feature/merged-base", type: "branch", sha: "merge" },
      { name: "feature/side", type: "branch", sha: "side" },
    ],
  };
  const comparison = indexBranchComparison(history).compare("base");
  expect(comparison.count).toBe(2);
  expect(comparison.rows(0, 100, NOW)).toMatchObject([
    { name: "feature/after-merge", ahead: lowerBound(2), behind: exact(0) },
    { name: "feature/merged-base", ahead: lowerBound(1), behind: exact(0) },
  ]);
});

test("lineage pages stay bounded for 1,500 branches and recent comparisons are reused", () => {
  const named = Array.from({ length: 1500 }, (_, i) => ({ type: "branch" as const, name: `feature/${i}`, sha: `c${i}` }));
  const history: RepoHistory = {
    commits: linear(20_000).commits,
    refs: [{ type: "branch", name: "main", sha: "c19999" }, ...named],
  };
  const index = indexBranchComparison(history);
  const initial = index.compare("c19999");
  expect(initial.count).toBe(1500);
  expect(initial.rows(0, 100, NOW)[99]?.ahead).toEqual(exact(19_900));
  expect(initial.rows(1400, 100, NOW)).toHaveLength(100);
  expect(initial.rows(1400, 100, NOW)[0]?.ahead).toEqual(exact(18_599));
  expect(index.compare("c19999")).toBe(initial);
  const leaf = index.compare("c0");
  expect(leaf.count).toBe(1500);
  expect(leaf.rows(0, 100, NOW)).toMatchObject([
    { name: "main", ahead: exact(0), behind: exact(19_999) },
    ...named.slice(1, 100).map(({ name }, i) => ({ name, ahead: exact(0), behind: exact(i + 1) })),
  ]);
  for (const ref of named.slice(1, 3)) index.compare(ref.sha);
  expect(index.compare("c19999")).not.toBe(initial);
});

describe("delta labels", () => {
  const text = (...args: Parameters<typeof describeDeltas>) => describeDeltas(...args).map((part) => part.text);

  test("omit exact zeros and keep one format for counted sides", () => {
    expect(text(exact(0), exact(3))).toEqual(["3 behind"]);
    expect(text(exact(2), exact(0))).toEqual(["2 ahead"]);
    expect(text(exact(2), exact(1_500))).toEqual(["2 ahead", "1,500 behind"]);
    expect(text(lowerBound(1), exact(0))).toEqual(["1+ ahead"]);
    expect(text(exact(0), exact(0))).toEqual(["Same history"]);
  });

  test("name an uncounted side instead of hiding it", () => {
    expect(describeDeltas(null, lowerBound(1))).toEqual([
      { text: "ahead unknown", unknown: true },
      { text: "1+ behind" },
    ]);
    expect(text(lowerBound(0), exact(2))).toEqual(["ahead unknown", "2 behind"]);
    expect(describeDeltas(null, null)).toEqual([{ text: "Counts need more history", unknown: true }]);
  });
});

test("the panel explains bounded counts only when a row has one", () => {
  const note = "Counts cover loaded history.";
  const exactHtml = renderToStaticMarkup(<BranchStatusList history={divergent} onJump={() => {}} />);
  expect(exactHtml).toContain("2 ahead");
  expect(exactHtml).not.toContain(note);
  const partial: RepoHistory = {
    commits: [commit("m2", ["m1", "x"], 0), commit("feat", ["m1"], 1), commit("m1", ["missing"], 2)],
    refs: [
      { name: "main", type: "branch", sha: "m2" },
      { name: "feature/forked", type: "branch", sha: "feat" },
      { name: "release/old", type: "branch", sha: "m1" },
    ],
  };
  const html = renderToStaticMarkup(<BranchStatusList history={partial} onJump={() => {}} />);
  expect(html).toContain(note);
  expect(html).toContain("ahead unknown");
  expect(html).toContain("1+ behind");
});

test("exact counts from GitHub replace partial labels, and pending rows say so", async () => {
  const { ExactCounts } = await import("@/lib/ingest/counts");
  const partial: RepoHistory = {
    commits: [commit("m2", ["m1", "x"], 0), commit("feat", ["m1"], 1), commit("old", ["m1"], 2), commit("m1", ["missing"], 3)],
    refs: [
      { name: "main", type: "branch", sha: "m2" },
      { name: "feature/forked", type: "branch", sha: "feat" },
      { name: "release/old", type: "branch", sha: "old" },
    ],
  };
  const counts = new ExactCounts("acme/widgets", false);
  counts.record("m2", [{ head: "feat", base: "m2", ahead: 1, behind: 7 }]);
  const pending = counts.request({ sha: "m2" }, [{ sha: "old" }], {
    fetchImpl: (() => new Promise<Response>(() => {})) as unknown as typeof fetch,
  });
  void pending;
  const html = renderToStaticMarkup(<BranchStatusList history={partial} counts={counts} onJump={() => {}} />);
  expect(html).toContain("1 ahead");
  expect(html).toContain("7 behind");
  expect(html).toContain("Counting…");
  expect(html).not.toContain("Counts cover loaded history.");
});
