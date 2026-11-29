import { describe, expect, test } from "bun:test";
import {
  FINDER_DEBOUNCE_MS,
  FINDER_DEBOUNCE_THRESHOLD,
  FINDER_RESULT_LIMIT,
  branchCountLabel,
  branchPrefix,
  fitRail,
  formatTipAge,
  groupBranches,
  indexBranches,
  matchQuality,
  searchBranches,
  searchDelay,
  type ActiveBranch,
} from "@/lib/graph";

const branch = (name: string, kind: ActiveBranch["kind"] = "open", tipRow = 0): ActiveBranch => ({
  name,
  tipSha: `sha-${name}`,
  tipRow,
  lane: 0,
  kind,
  priority: kind === "default" ? 0 : kind === "staging" ? 1 : 2,
});

describe("fitRail (COA-811)", () => {
  // Chips 50px wide with an 8px gap → right edges at 50, 108, 166, 224.
  const ends = [50, 108, 166, 224];

  test("everything fits: no more control", () => {
    expect(fitRail(ends, 230, 80, 8)).toEqual({ visible: 4, more: false });
  });

  test("overflow reserves room for the more control", () => {
    // 200 of room: 200 - 80 - 8 = 112 for chips → 2 fit.
    expect(fitRail(ends, 200, 80, 8)).toEqual({ visible: 2, more: true });
  });

  test("the cap keeps wide rails compact; the control sits outside it", () => {
    // Plenty of room, but the strip is capped at 120 → 2 chips + control.
    expect(fitRail(ends, 1000, 80, 8, false, 120)).toEqual({ visible: 2, more: true });
    // Under the cap everything still fits.
    expect(fitRail(ends, 1000, 80, 8, false, 300)).toEqual({ visible: 4, more: false });
  });

  test("branches beyond the rendered chips force the control and its room", () => {
    expect(fitRail(ends, 230, 80, 8, true)).toEqual({ visible: 2, more: true });
    expect(fitRail([], 230, 80, 8, true)).toEqual({ visible: 0, more: true });
  });

  test("a rail too narrow for any chip still offers the control", () => {
    expect(fitRail(ends, 60, 80, 8)).toEqual({ visible: 0, more: true });
    expect(fitRail([], 60, 80, 8)).toEqual({ visible: 0, more: false });
  });
});

describe("groupBranches (COA-811)", () => {
  const ranked = [
    branch("main", "default"),
    branch("develop", "staging"),
    branch("feat/a", "open", 1),
    branch("pr-assets/1", "open", 2),
    branch("feat/b", "open", 3),
    branch("claude/x", "open", 4),
    branch("rabbit-hole", "open", 5),
    branch("pr-assets/2", "open", 6),
  ];

  test("pinned first, shared prefixes by most recent member, singletons in Other", () => {
    const groups = groupBranches(ranked);
    expect(groups.map((g) => g.label)).toEqual(["Pinned", "feat/", "pr-assets/", "Other"]);
    expect(groups[0]?.items.map((b) => b.name)).toEqual(["main", "develop"]);
    expect(groups[1]?.items.map((b) => b.name)).toEqual(["feat/a", "feat/b"]);
    expect(groups[3]?.items.map((b) => b.name)).toEqual(["claude/x", "rabbit-hole"]);
  });

  test("branchPrefix", () => {
    expect(branchPrefix("feat/a/b")).toBe("feat/");
    expect(branchPrefix("main")).toBeNull();
    expect(branchPrefix("/odd")).toBeNull();
  });
});

describe("searchBranches (COA-811)", () => {
  const ranked = [
    branch("main", "default"),
    branch("develop", "staging"),
    branch("feat/memory-feedback", "open", 1),
    branch("pr-assets/181", "open", 2),
    branch("memory-upgrade-v2", "open", 3),
    branch("feat/speak-realtime-agent", "open", 4),
    branch("fix/summarizer-user-turn", "open", 5),
    branch("feat/memory-context-mindmap", "open", 6),
  ];
  const index = indexBranches(ranked);
  const names = (query: string) =>
    searchBranches(index, query).groups.flatMap((g) => g.items.map((b) => b.name));

  test("empty query is the grouped browse view", () => {
    const result = searchBranches(index, "  ");
    expect(result.groups.map((g) => g.label)).toEqual(["Pinned", "feat/", "Other"]);
    expect(result.matched).toBe(ranked.length);
  });

  test("typing gives one flat list ranked by match quality, then recency", () => {
    // "memory": name start (memory-upgrade-v2) beats segment starts
    // (feat/memory-…), which keep their rank order between themselves.
    expect(names("memory")).toEqual([
      "memory-upgrade-v2",
      "feat/memory-feedback",
      "feat/memory-context-mindmap",
    ]);
    expect(searchBranches(index, "memory").groups.map((g) => g.label)).toEqual(["Matches"]);
  });

  test("every term must match, case-insensitive; exact names come first", () => {
    expect(names("FEAT agent")).toEqual(["feat/speak-realtime-agent"]);
    expect(names("main")).toEqual(["main"]);
    expect(names("zzz")).toEqual([]);
    expect(searchBranches(index, "zzz").matched).toBe(0);
  });

  test("matchQuality tiers", () => {
    expect(matchQuality("main", ["main"])).toBe(0);
    expect(matchQuality("main-old", ["main"])).toBe(1);
    expect(matchQuality("feat/main", ["main"])).toBe(2);
    expect(matchQuality("fix_user", ["user"])).toBe(2);
    expect(matchQuality("domain", ["main"])).toBe(3);
    expect(matchQuality("domain", ["main", "x"])).toBe(-1);
  });

  test("results are capped; matched still reports the full count", () => {
    const many = indexBranches(
      Array.from({ length: 1500 }, (_, i) => branch(`feat/b-${i}`, "open", i)),
    );
    const browse = searchBranches(many, "");
    expect(browse.shown).toBe(FINDER_RESULT_LIMIT);
    expect(browse.groups.flatMap((g) => g.items)).toHaveLength(FINDER_RESULT_LIMIT);
    expect(browse.matched).toBe(1500);
    const typed = searchBranches(many, "b-1");
    expect(typed.shown).toBe(FINDER_RESULT_LIMIT);
    expect(typed.matched).toBeGreaterThan(FINDER_RESULT_LIMIT);
  });

  test("searching 5,000 branches stays well inside a frame budget", () => {
    const big = Array.from({ length: 5000 }, (_, i) =>
      branch(`${["feat", "fix", "pr-assets", "chore"][i % 4]}/topic-${i}-${(i * 7919) % 1000}`, "open", i),
    );
    const started = performance.now();
    const bigIndex = indexBranches(big);
    for (const query of ["f", "fe", "fea", "feat", "feat/", "feat/t", "feat/topic-4", "7"]) {
      searchBranches(bigIndex, query);
    }
    // Index + 8 keystrokes; generous for CI, but catches accidental O(n²).
    expect(performance.now() - started).toBeLessThan(100);
  });

  test("debounce only for very large repos", () => {
    expect(searchDelay(27)).toBe(0);
    expect(searchDelay(FINDER_DEBOUNCE_THRESHOLD)).toBe(0);
    expect(searchDelay(FINDER_DEBOUNCE_THRESHOLD + 1)).toBe(FINDER_DEBOUNCE_MS);
    expect(FINDER_DEBOUNCE_MS).toBe(250);
  });
});

describe("labels", () => {
  test("branchCountLabel matches the commit count voice", () => {
    expect(branchCountLabel(1)).toBe("1 branch");
    expect(branchCountLabel(27)).toBe("27 branches");
    expect(branchCountLabel(1204)).toBe(`${(1204).toLocaleString()} branches`);
  });

  test("formatTipAge is compact", () => {
    const now = Date.parse("2026-11-28T12:00:00Z");
    const ago = (ms: number) => new Date(now - ms).toISOString();
    const min = 60_000;
    expect(formatTipAge(ago(10_000), now)).toBe("now");
    expect(formatTipAge(ago(5 * min), now)).toBe("5m");
    expect(formatTipAge(ago(3 * 60 * min), now)).toBe("3h");
    expect(formatTipAge(ago(2 * 1440 * min), now)).toBe("2d");
    expect(formatTipAge(ago(15 * 1440 * min), now)).toBe("2w");
    expect(formatTipAge(ago(120 * 1440 * min), now)).toBe("4mo");
    expect(formatTipAge(ago(800 * 1440 * min), now)).toBe("2y");
    expect(formatTipAge(undefined, now)).toBe("");
  });
});

describe("rail styles", () => {
  test("rail is one line; the finder is a top-layer popover", async () => {
    const css = await Bun.file("components/graph/graph.module.css").text();
    expect(css).toMatch(/\.branchRail\s*\{[^}]*align-items:\s*center/);
    expect(css).not.toMatch(/\.branchRailList\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(css).toMatch(/\.branchRailItem\[data-concealed\]\s*\{[^}]*position:\s*absolute[^}]*visibility:\s*hidden/);
    // Wide screens: the strip is content-sized up to a cap.
    expect(css).toMatch(/\.branchRailList\s*\{[^}]*max-width:\s*var\(--branch-strip-max, 48rem\)/);
    expect(css).toMatch(/\.branchRailMore::after\s*\{[^}]*min-height:\s*var\(--touch-target\)/);
    expect(css).toMatch(/\.branchFinder:popover-open\s*\{[^}]*display:\s*flex/);
    // Finder rows enter from the left with a capped stagger, off for reduced motion.
    expect(css).toMatch(/@keyframes branchFinderIn\s*\{\s*from\s*\{[^}]*translateX\(calc\(var\(--space-3\) \* -1\)\)/);
    expect(css).toMatch(/animation-delay:\s*calc\(min\(var\(--i, 0\), 12\)/);
  });

  test("the clipped strip leaves room for the traced ring without moving chips", async () => {
    const css = await Bun.file("components/graph/graph.module.css").text();
    expect(css).toMatch(/\.branchRailList\s*\{[^}]*padding:\s*var\(--space-1\)/);
    expect(css).toMatch(/\.branchRailList\s*\{[^}]*margin:\s*calc\(var\(--space-1\) \* -1\)/);
  });

  test("press feel: asymmetric press/release tokens, sized per control", async () => {
    const globals = await Bun.file("app/globals.css").text();
    expect(globals).toMatch(/--press-scale:\s*0\.97/);
    expect(globals).toMatch(/--press-scale-compact:\s*0\.92/);
    expect(globals).toMatch(/--duration-press:\s*80ms/);
    expect(globals).toMatch(/--ease-release:\s*linear\(/);
    expect(globals).toMatch(/@supports not \(transition-timing-function: linear\(0, 1\)\)/);

    const graph = await Bun.file("components/graph/graph.module.css").text();
    const repo = await Bun.file("components/repo/repo.module.css").text();
    // Resting state carries the release spring; :active carries the press curve.
    for (const css of [graph, repo]) {
      expect(css).toContain("transform var(--duration-release) var(--ease-release)");
      expect(css).toContain("transform var(--duration-press) var(--ease-press)");
      expect(css).not.toContain("color-mix(in srgb, var(--accent) 18%"); // no accent flash
    }
    expect(graph).toMatch(/\.zoomButton:active\s*\{[^}]*scale\(var\(--press-scale-compact\)\)/);
    for (const control of ["agentToggle", "glanceToggle", "refreshButton"]) {
      expect(repo).toContain(`.${control}:active:not(:disabled)`);
    }
  });

  test("control chrome is excluded from select-all; the SHA value isn't", async () => {
    const globals = await Bun.file("app/globals.css").text();
    expect(globals).toMatch(/button,\s*\[role="button"\],\s*\[role="tab"\],\s*img,\s*svg\s*\{[^}]*user-select:\s*none/);
    const copy = await Bun.file("components/ui/copy-button.module.css").text();
    expect(copy).toMatch(/\.value\s*\{[^}]*user-select:\s*text/);
  });

  test("grab cursor only while Agent is open to receive a drag", async () => {
    const css = await Bun.file("components/graph/graph.module.css").text();
    expect(css).not.toMatch(/^\.agentDrag\s*\{[^}]*cursor:\s*grab/m);
    expect(css).toMatch(/button\.badge\s*\{[^}]*cursor:\s*pointer/);
    expect(css).toMatch(/:global\(\[data-agent-open="true"\]\) \.agentDrag/);
  });
});

describe("Agent answer inline spacing", () => {
  test("adjacent parts get a boundary space only where none exists", async () => {
    const { needsInlineSpace } = await import("@/components/agent/gen-ui/primitives");
    const text = (t: string) => ({ type: "text", text: t }) as const;
    const date = { type: "date", iso: "2026-11-19T05:20:00Z" } as const;
    const commit = { type: "commit", sha: "de4b70d" } as const;
    // The screenshot bug: date part followed directly by "05:20".
    expect(needsInlineSpace(date as never, text("05:20") as never)).toBe(true);
    expect(needsInlineSpace(date as never, text(" 05:20") as never)).toBe(false);
    expect(needsInlineSpace(commit as never, text(": #182") as never)).toBe(false);
    expect(needsInlineSpace(commit as never, text(", then") as never)).toBe(false);
    expect(needsInlineSpace(text("(") as never, commit as never)).toBe(false);
    expect(needsInlineSpace(text("see") as never, commit as never)).toBe(true);
    expect(needsInlineSpace(commit as never, date as never)).toBe(true);
  });
});
