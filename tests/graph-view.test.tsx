import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { GraphView } from "@/components/graph/GraphView";
import { DEFAULT_MAX_LANES, layoutGraph } from "@/lib/graph";
import type { RepoHistory } from "@/lib/graph";
import { commit, heavyMerge, linear, withHead } from "./fixtures/history";

/**
 * Renderer contract: accessibility roles, non-color cues, and virtualization.
 * CSS-module class names render empty under bun test, so assertions stick to
 * structure and ARIA, never class names.
 */

function render(history: RepoHistory, selectedSha?: string) {
  const layout = layoutGraph(history);
  return renderToStaticMarkup(
    <GraphView history={history} layout={layout} selectedSha={selectedSha} />,
  );
}

const count = (html: string, needle: string) => html.split(needle).length - 1;

describe("GraphView accessibility", () => {
  const history = withHead([
    commit("m", ["t1", "f"], 0),
    commit("t1", ["base"], 1),
    commit("f", ["base"], 2),
    commit("base", [], 3),
  ]);

  test("exposes the graph as a keyboard-focusable listbox of commits", () => {
    const html = render(history);
    expect(html).toContain('role="listbox"');
    expect(html).toContain('aria-label="Commit graph, 4 commits"');
    expect(html).toContain('tabindex="0"');
    expect(count(html, 'role="option"')).toBe(4);
    expect(html).toContain('aria-posinset="1"');
    expect(html).toContain(`aria-setsize="4"`);
  });

  test("agent lens marks referenced rows without replacing selection", () => {
    const history = linear(4);
    const layout = layoutGraph(history);
    const html = renderToStaticMarkup(
      <GraphView
        history={history}
        layout={layout}
        selectedSha={history.commits[0]!.sha}
        lensShas={[history.commits[1]!.sha, history.commits[2]!.sha]}
      />,
    );
    expect(html).toContain('data-lens="true"');
    expect(html).toContain(`aria-selected="true"`);
  });

  test("selection is reflected in aria-activedescendant and aria-selected", () => {
    const html = render(history, "f");
    expect(html).toContain('aria-activedescendant="gv-f"');
    expect(count(html, 'aria-selected="true"')).toBe(1);
    expect(html).toContain('id="gv-f" role="option" aria-selected="true"');
  });

  test("announces merge commits and exposes branch controls outside the listbox", () => {
    const html = render(history);
    const listbox = html.slice(html.indexOf('role="listbox"'), html.indexOf('>main</button>', html.indexOf('role="listbox"')));
    expect(listbox).toContain("Merge commit");
    expect(listbox).toContain("</div></div><span");
    expect(listbox.lastIndexOf("</div></div><span")).toBeLessThan(listbox.indexOf("<button"));
  });

  test("the SVG is decorative and rows show the message with metadata hidden by default", () => {
    const html = render(history);
    expect(html).toMatch(/<svg[^>]*aria-hidden="true"/);
    expect(html).toContain("change m");
    expect(html).not.toContain(">ada<");
    expect(html).not.toContain("2026-06-01");
  });

  test("zoom controls are labelled buttons", () => {
    const html = render(history);
    for (const label of ["Zoom in", "Zoom out", "100% Reset zoom"]) {
      expect(html).toContain(`aria-label="${label}"`);
    }
  });

  test("merge commits are hollow rings — a shape cue, not color alone", () => {
    const html = render(history);
    const circles = html.match(/<circle[^>]*>/g)!;
    expect(circles).toHaveLength(4);
    const hollow = circles.filter((c) => c.includes('stroke-width="2"'));
    expect(hollow).toHaveLength(1); // only the merge commit m
    expect(hollow[0]).toContain("var(--bg-elevated)");
  });

  test("merged branches keep their recovered name as a quiet annotation", () => {
    const merged: RepoHistory = withHead([
      { ...commit("m", ["t1", "f"], 0), message: "Merge branch 'feature/auth'" },
      commit("t1", ["base"], 1),
      commit("f", ["base"], 2),
      commit("base", [], 3),
    ]);
    const html = renderToStaticMarkup(
      <GraphView history={merged} layout={layoutGraph(merged)} />,
    );
    expect(html).toMatch(/data-ref-type="merged"[^>]*>feature\/auth</);
  });

  test("branch and tag refs render as badges on their rows", () => {
    const html = render(history);
    expect(html).toContain(">main</button>"); // branch badges are trace buttons
    expect(html).not.toContain(">HEAD<"); // HEAD duplicates the default branch
  });

  test("ranked active-branch rail lists open tips in stable order", () => {
    const open: RepoHistory = {
      commits: [
        commit("d0", ["m0"], 0),
        commit("m0", ["base"], 1),
        commit("fa", ["base"], 2),
        commit("base", [], 3),
      ],
      refs: [
        { name: "HEAD", type: "head", sha: "m0" },
        { name: "main", type: "branch", sha: "m0" },
        { name: "develop", type: "branch", sha: "d0" },
        { name: "feat/a", type: "branch", sha: "fa" },
      ],
    };
    const html = renderToStaticMarkup(
      <GraphView history={open} layout={layoutGraph(open)} defaultBranch="main" />,
    );
    expect(html).toContain('aria-label="Active branches"');
    expect(html).toContain(">3 branches<");
    // Rail order: trunk → staging → open (not tip-row order alone).
    const rail = html.slice(
      html.indexOf('aria-label="Active branches"'),
      html.indexOf('role="listbox"'),
    );
    expect(rail.indexOf(">main<")).toBeLessThan(rail.indexOf(">develop<"));
    expect(rail.indexOf(">develop<")).toBeLessThan(rail.indexOf(">feat/a<"));
  });

  test("active-branch rail reaches every active branch: no cap (COA-811)", () => {
    const many = 40;
    const open: RepoHistory = {
      commits: [commit("main", ["base"], 0), commit("tip", ["base"], 1), commit("base", [], 2)],
      refs: [
        { name: "main", type: "branch", sha: "main" },
        ...Array.from({ length: many }, (_, i) => ({
          name: `feat/${i}`,
          type: "branch" as const,
          sha: "tip",
        })),
      ],
    };
    const html = render(open);
    expect(html).toContain('aria-label="Active branches"');
    expect(html).toContain(`>${many + 1} branches<`);
    // Server render is unmeasured: every chip is present in rank order; the
    // client then conceals what doesn't fit and offers the rest in the finder.
    expect(count(html, " — jump to tip and trace")).toBe(many + 1);
    expect(html).toContain('popover="auto"');
    expect(html).toContain('aria-keyshortcuts="/"');
  });

  test("active-branch rail can be suppressed", () => {
    const html = renderToStaticMarkup(
      <GraphView
        history={history}
        layout={layoutGraph(history)}
        showActiveBranchRail={false}
      />,
    );
    expect(html).not.toContain('aria-label="Active branches"');
  });

  test("only the named rail item is pressed when two branches share a tip", () => {
    const open: RepoHistory = {
      commits: [commit("main", ["base"], 0), commit("tip", ["base"], 1), commit("base", [], 2)],
      refs: [
        { name: "main", type: "branch", sha: "main" },
        { name: "feature/one", type: "branch", sha: "tip" },
        { name: "feature/two", type: "branch", sha: "tip" },
      ],
    };
    const html = renderToStaticMarkup(
      <GraphView
        history={open}
        layout={layoutGraph(open)}
        trace={{ kind: "branch", name: "feature/two", tipSha: "tip" }}
        onTraceChange={() => {}}
      />,
    );
    const rail = html.slice(html.indexOf('aria-label="Active branches"'), html.indexOf('role="listbox"'));
    expect(rail).toMatch(/aria-pressed="true"[^>]*>feature\/two<\/button>/);
    expect(rail).toMatch(/aria-pressed="false"[^>]*>feature\/one<\/button>/);
  });

  test("branch badges are trace controls; tags are plain markers (COA-84)", () => {
    const tagged: RepoHistory = {
      commits: history.commits,
      refs: [...history.refs, { name: "v1.0.0", type: "tag", sha: "base" }],
    };
    const html = renderToStaticMarkup(<GraphView history={tagged} layout={layoutGraph(tagged)} />);
    // Branch badge: a button that toggles the trace, not yet pressed.
    expect(html).toMatch(/<button[^>]*data-ref-type="branch"[^>]*aria-pressed="false"[^>]*>main</);
    expect(html).toContain('title="Trace main"');
    // Tag badge: a non-interactive span keyed by its own name tooltip.
    expect(html).toMatch(/<span[^>]*data-ref-type="tag"[^>]*title="v1.0.0"/);
  });

  test("main's badge wears the fixed trunk color, tying label to line", () => {
    const html = render(history);
    const badge = html.match(/<button[^>]*data-ref-type="branch"[^>]*>main<\/button>/)![0];
    expect(badge).toContain("var(--branch-trunk)");
  });

  test("long-term branches carry fixed identity colors", () => {
    const withDevelop: RepoHistory = {
      commits: history.commits,
      refs: [
        ...history.refs,
        { name: "develop", type: "branch", sha: "f" },
        { name: "feature/very-long-name", type: "branch", sha: "t1" },
        { name: "v1.0.0", type: "tag", sha: "base" },
      ],
    };
    const html = renderToStaticMarkup(
      <GraphView history={withDevelop} layout={layoutGraph(withDevelop)} />,
    );
    expect(html).toMatch(/data-ref-type="branch"[^>]*data-branch-role="main"[^>]*>main</);
    expect(html).toMatch(/data-ref-type="branch"[^>]*data-branch-role="develop"[^>]*>develop</);
    // Tip-row anchor badges are filled with the lane color (dark text on color).
    const main = html.match(
      /<button[^>]*data-ref-type="branch"[^>]*data-branch-role="main"[^>]*>/,
    )![0];
    expect(main).toContain("background:var(--branch-trunk)");
    const develop = html.match(
      /<button[^>]*data-ref-type="branch"[^>]*data-branch-role="develop"[^>]*>/,
    )![0];
    expect(develop).toContain("background:var(--branch-develop)");
    expect(main).toContain("var(--on-accent)");
    // Short-lived branches and tags get no identity role on tip-row badges.
    expect(html).not.toMatch(/data-ref-type="branch"[^>]*data-branch-role[^>]*>feature\/very-long-name</);
    expect(html).not.toMatch(/data-ref-type="tag"[^>]*data-branch-role/);
  });
});

describe("GraphView virtualization", () => {
  test("never refers to a selected option outside the rendered window", () => {
    const html = render(linear(100), "c99");
    expect(html).not.toContain('id="gv-c99"');
    expect(html).not.toContain("aria-activedescendant");
  });

  test("only the rows near the viewport reach the DOM", () => {
    const history = heavyMerge(10_000, 6); // 20k commits
    const layout = layoutGraph(history);
    const html = renderToStaticMarkup(<GraphView history={history} layout={layout} />);

    const options = count(html, 'role="option"');
    expect(options).toBeGreaterThan(10); // fills the initial viewport
    expect(options).toBeLessThan(60); // …but never the whole history
    expect(count(html, "<circle")).toBe(options);
    expect(html).toContain(`aria-setsize="${layout.placements.length}"`);
  });

  test("lane colors come from the cyclic token palette", () => {
    const history = heavyMerge(20, 8);
    const layout = layoutGraph(history, { maxLanes: DEFAULT_MAX_LANES });
    const html = renderToStaticMarkup(<GraphView history={history} layout={layout} />);
    expect(html).toContain("var(--branch-trunk)"); // main's spine
    expect(html).toContain("var(--lane-1)");
    expect(html).not.toMatch(/(stroke|fill)="#/);
  });
});

describe("GraphView staple branch colors (COA-784)", () => {
  // develop forks from base; feature forks from develop. main is the default.
  const history: RepoHistory = {
    commits: [
      commit("m2", ["m1"], 0),
      commit("feat", ["d1"], 1),
      commit("d1", ["base"], 2),
      commit("m1", ["base"], 3),
      commit("base", [], 4),
    ],
    refs: [
      { name: "main", type: "branch", sha: "m2" },
      { name: "develop", type: "branch", sha: "d1" },
      { name: "feature/x", type: "branch", sha: "feat" },
      { name: "HEAD", type: "head", sha: "m2" },
    ],
  };
  const circleFill = (html: string, sha: string) => {
    const rows = [...html.matchAll(/<circle[^>]*>/g)].map((match) => match[0]);
    const order = layoutGraph(history).placements.findIndex((placed) => placed.sha === sha);
    return rows[order]!.match(/fill="([^"]+)"/)![1];
  };

  test("trunk and develop commits wear fixed colors; other branches never do", () => {
    const html = render(history);
    expect(circleFill(html, "m2")).toBe("var(--branch-trunk)");
    expect(circleFill(html, "base")).toBe("var(--branch-trunk)");
    expect(circleFill(html, "d1")).toBe("var(--branch-develop)");
    const feature = circleFill(html, "feat");
    expect(feature).toMatch(/^var\(--lane-\d\)$/);
  });

  test("a default branch with an unusual name wears the trunk color", () => {
    const renamed: RepoHistory = {
      ...history,
      refs: history.refs.map((ref) => (ref.name === "main" ? { ...ref, name: "production" } : ref)),
    };
    const html = renderToStaticMarkup(
      <GraphView history={renamed} layout={layoutGraph(renamed)} defaultBranch="production" />,
    );
    expect(circleFill(html, "m2")).toBe("var(--branch-trunk)");
    expect(html).toMatch(/data-branch-role="main"[^>]*>production</);
  });
});
