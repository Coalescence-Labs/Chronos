import { describe, expect, test } from "bun:test";
import {
  branchCountLabel,
  branchPrefix,
  fitRail,
  formatTipAge,
  groupBranches,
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
    expect(fitRail(ends, 230, 80, 8, false)).toEqual({ visible: 4, more: false });
  });

  test("overflow reserves room for the more control", () => {
    // 200 wide: only 200 - 80 - 8 = 112 for chips → 2 fit.
    expect(fitRail(ends, 200, 80, 8, false)).toEqual({ visible: 2, more: true });
  });

  test("the decision doesn't flip when the control itself appears", () => {
    // Once shown, the strip shrinks by the control; the answer must not change.
    const shown = fitRail(ends, 200 - 80 - 8, 80, 8, true);
    expect(shown).toEqual({ visible: 2, more: true });
    // And widening back past the full width hides the control again.
    expect(fitRail(ends, 230 - 80 - 8, 80, 8, true)).toEqual({ visible: 4, more: false });
  });

  test("a rail too narrow for any chip still offers the control", () => {
    expect(fitRail(ends, 60, 80, 8, false)).toEqual({ visible: 0, more: true });
    expect(fitRail([], 60, 80, 8, false)).toEqual({ visible: 0, more: false });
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

  test("filter keeps names containing every term, case-insensitive, with stable groups", () => {
    const groups = groupBranches(ranked, "PR 2");
    expect(groups.map((g) => g.label)).toEqual(["pr-assets/"]);
    expect(groups[0]?.items.map((b) => b.name)).toEqual(["pr-assets/2"]);
    // A prefix group stays a group even when the filter leaves one member.
    expect(groupBranches(ranked, "feat/b").map((g) => g.label)).toEqual(["feat/"]);
    expect(groupBranches(ranked, "zzz")).toEqual([]);
  });

  test("branchPrefix", () => {
    expect(branchPrefix("feat/a/b")).toBe("feat/");
    expect(branchPrefix("main")).toBeNull();
    expect(branchPrefix("/odd")).toBeNull();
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
    expect(css).toMatch(/\.branchRailItem\[data-concealed\]\s*\{[^}]*visibility:\s*hidden/);
    expect(css).toMatch(/\.branchRailMore::after\s*\{[^}]*min-height:\s*var\(--touch-target\)/);
    expect(css).toMatch(/\.branchFinder:popover-open\s*\{[^}]*display:\s*flex/);
  });

  test("grab cursor only while Agent is open to receive a drag", async () => {
    const css = await Bun.file("components/graph/graph.module.css").text();
    expect(css).not.toMatch(/^\.agentDrag\s*\{[^}]*cursor:\s*grab/m);
    expect(css).toMatch(/button\.badge\s*\{[^}]*cursor:\s*pointer/);
    expect(css).toMatch(/:global\(\[data-agent-open="true"\]\) \.agentDrag/);
  });
});
