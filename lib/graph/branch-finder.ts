import type { ActiveBranch } from "./active-branches";

/**
 * Pure helpers for the one-line active-branch rail and its "+N more" finder
 * (COA-811). No DOM: the rail measures, these decide.
 */

export interface RailFit {
  /** How many non-pinned chips to show, in rank order. */
  visible: number;
  /** Whether the "+N more" control is shown. */
  more: boolean;
}

/**
 * Decide how many ranked chips fit on one line.
 *
 * `ends[i]` is the right edge of chip i measured from the strip's left edge.
 * `stripWidth` is the strip's current width, which already excludes the
 * "+N more" control when `moreShown`. Deciding from the full width (strip plus
 * the control) means showing or hiding the control never changes the answer,
 * so a ResizeObserver on the rail can't oscillate.
 */
export function fitRail(
  ends: readonly number[],
  stripWidth: number,
  moreWidth: number,
  gap: number,
  moreShown: boolean,
): RailFit {
  if (ends.length === 0) return { visible: 0, more: false };
  const full = stripWidth + (moreShown ? moreWidth + gap : 0);
  // Half a pixel of slack absorbs subpixel layout.
  const last = ends[ends.length - 1] ?? 0;
  if (last <= full + 0.5) return { visible: ends.length, more: false };
  const available = full - moreWidth - gap + 0.5;
  let visible = 0;
  while (visible < ends.length && (ends[visible] ?? Infinity) <= available) visible++;
  return { visible, more: true };
}

/** "feat/" for "feat/x"; null for names without a prefix. */
export function branchPrefix(name: string): string | null {
  const slash = name.indexOf("/");
  return slash > 0 ? name.slice(0, slash + 1) : null;
}

export interface BranchGroup {
  key: string;
  label: string;
  items: ActiveBranch[];
}

const isPinned = (branch: ActiveBranch) => branch.kind === "default" || branch.kind === "staging";

/**
 * Group ranked branches for the finder: pinned staples first, then one group
 * per prefix shared by two or more branches (ordered by their most recent
 * member), then everything else. Membership is decided on the full list so
 * groups don't reshuffle while filtering; `query` then keeps branches whose
 * name contains every whitespace-separated term (case-insensitive).
 */
export function groupBranches(branches: readonly ActiveBranch[], query = ""): BranchGroup[] {
  const prefixCounts = new Map<string, number>();
  for (const branch of branches) {
    if (isPinned(branch)) continue;
    const prefix = branchPrefix(branch.name);
    if (prefix) prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + 1);
  }

  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (name: string) => {
    const lower = name.toLowerCase();
    return terms.every((term) => lower.includes(term));
  };

  const pinned: ActiveBranch[] = [];
  const other: ActiveBranch[] = [];
  const byPrefix = new Map<string, ActiveBranch[]>();
  for (const branch of branches) {
    if (!matches(branch.name)) continue;
    if (isPinned(branch)) {
      pinned.push(branch);
      continue;
    }
    const prefix = branchPrefix(branch.name);
    if (prefix && (prefixCounts.get(prefix) ?? 0) >= 2) {
      const list = byPrefix.get(prefix);
      if (list) list.push(branch);
      else byPrefix.set(prefix, [branch]);
    } else {
      other.push(branch);
    }
  }

  const groups: BranchGroup[] = [];
  if (pinned.length) groups.push({ key: "pinned", label: "Pinned", items: pinned });
  // Map preserves insertion order = rank order of each prefix's first member.
  for (const [prefix, items] of byPrefix) groups.push({ key: prefix, label: prefix, items });
  if (other.length) groups.push({ key: "other", label: "Other", items: other });
  return groups;
}

/** Compact age of a tip: "now", "5m", "3h", "2d", "3w", "4mo", "2y". */
export function formatTipAge(iso: string | undefined, now: number): string {
  if (!iso) return "";
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const minutes = Math.max(0, Math.floor((now - then) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  if (days < 30) return `${Math.floor(days / 7)}w`;
  if (days < 365) return `${Math.floor(days / 30)}mo`;
  return `${Math.floor(days / 365)}y`;
}

/** "1 branch", "27 branches", "1,204 branches" — matches the commit count. */
export function branchCountLabel(count: number): string {
  return `${count.toLocaleString()} ${count === 1 ? "branch" : "branches"}`;
}
