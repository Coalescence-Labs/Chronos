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
 * `ends[i]` is where chip i would end if chips 0..i were laid out in a row
 * (cumulative natural widths plus gaps). `room` is the rail space left for
 * the strip plus, when needed, a gap and the "+N more" control; `cap` limits
 * the strip itself (wide screens stay a compact group). Inputs never depend
 * on the strip's current width or on whether the control is showing, so a
 * ResizeObserver on the rail can't oscillate.
 */
export function fitRail(
  ends: readonly number[],
  room: number,
  moreWidth: number,
  gap: number,
  /** Branches exist beyond the rendered chips, so the control must show. */
  mustShowMore = false,
  cap = Number.POSITIVE_INFINITY,
): RailFit {
  if (ends.length === 0) return { visible: 0, more: mustShowMore };
  // Half a pixel of slack absorbs subpixel layout.
  const last = ends[ends.length - 1] ?? 0;
  if (!mustShowMore && last <= Math.min(room, cap) + 0.5) return { visible: ends.length, more: false };
  const available = Math.min(cap, room - moreWidth - gap) + 0.5;
  let visible = 0;
  while (visible < ends.length && (ends[visible] ?? Infinity) <= available) visible++;
  return { visible, more: true };
}

/** "feat/" for "feat/x"; null for names without a prefix. */
export function branchPrefix(name: string): string | null {
  const slash = name.indexOf("/");
  return slash > 0 ? name.slice(0, slash + 1) : null;
}

export type FinderBranch = Pick<ActiveBranch, "name" | "kind">;

export interface BranchGroup<T extends FinderBranch = ActiveBranch> {
  key: string;
  label: string;
  items: T[];
}

/** Most chips one line can show on any screen; the rest are "+N more". */
export const RAIL_RENDER_LIMIT = 48;
/** Most finder rows rendered at once; typing narrows the rest. */
export const FINDER_RESULT_LIMIT = 100;
/** Above this many branches, filtering waits for a typing pause. */
export const FINDER_DEBOUNCE_THRESHOLD = 300;
export const FINDER_DEBOUNCE_MS = 250;

/** Typing-pause delay before filtering: none for small repos (instant
 *  feels better), FINDER_DEBOUNCE_MS for very large ones. */
export function searchDelay(branchCount: number): number {
  return branchCount > FINDER_DEBOUNCE_THRESHOLD ? FINDER_DEBOUNCE_MS : 0;
}

const isPinned = (branch: FinderBranch) => branch.kind === "default" || branch.kind === "staging";

/** Precomputed per branch list, so a keystroke never re-lowercases names. */
export interface BranchIndex<T extends FinderBranch = ActiveBranch> {
  branches: readonly T[];
  lower: readonly string[];
  prefixCounts: ReadonlyMap<string, number>;
}

export function indexBranches<T extends FinderBranch>(branches: readonly T[]): BranchIndex<T> {
  const prefixCounts = new Map<string, number>();
  for (const branch of branches) {
    if (isPinned(branch)) continue;
    const prefix = branchPrefix(branch.name);
    if (prefix) prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + 1);
  }
  return { branches, lower: branches.map((branch) => branch.name.toLowerCase()), prefixCounts };
}

/**
 * Browse view (empty query): pinned staples first, then one group per prefix
 * shared by two or more branches (ordered by their most recent member), then
 * everything else, all in rank order.
 */
export function groupBranches<T extends FinderBranch>(branches: readonly T[] | BranchIndex<T>): BranchGroup<T>[] {
  const index = "lower" in branches ? branches : indexBranches(branches);
  const pinned: T[] = [];
  const other: T[] = [];
  const byPrefix = new Map<string, T[]>();
  for (const branch of index.branches) {
    if (isPinned(branch)) {
      pinned.push(branch);
      continue;
    }
    const prefix = branchPrefix(branch.name);
    if (prefix && (index.prefixCounts.get(prefix) ?? 0) >= 2) {
      const list = byPrefix.get(prefix);
      if (list) list.push(branch);
      else byPrefix.set(prefix, [branch]);
    } else {
      other.push(branch);
    }
  }
  const groups: BranchGroup<T>[] = [];
  if (pinned.length) groups.push({ key: "pinned", label: "Pinned", items: pinned });
  // Map preserves insertion order = rank order of each prefix's first member.
  for (const [prefix, items] of byPrefix) groups.push({ key: prefix, label: prefix, items });
  if (other.length) groups.push({ key: "other", label: "Other", items: other });
  return groups;
}

/**
 * Match quality for a lowercased name against lowercased terms (lower is
 * better), or -1 when any term is missing. The first term decides quality:
 * 0 exact name, 1 name starts with it, 2 a path/word segment starts with it
 * (after "/", "-", "_" or "."), 3 contains it.
 */
export function matchQuality(name: string, terms: readonly string[]): number {
  for (const term of terms) if (!name.includes(term)) return -1;
  const first = terms[0];
  if (first === undefined) return 3;
  if (name === first) return 0;
  if (name.startsWith(first)) return 1;
  for (let at = name.indexOf(first); at > 0; at = name.indexOf(first, at + 1)) {
    if ("/-_.".includes(name[at - 1] ?? "")) return 2;
  }
  return 3;
}

export interface FinderResult<T extends FinderBranch = ActiveBranch> {
  groups: BranchGroup<T>[];
  /** Branches matching the query (all of them when the query is empty). */
  matched: number;
  /** Rows actually rendered, at most `limit`. */
  shown: number;
}

/**
 * Finder results. Empty query: the grouped browse view. Otherwise one flat
 * "Matches" list ranked by match quality, ties kept in rank (recency) order.
 * Either way at most `limit` rows are returned so huge repos stay fast.
 */
export function searchBranches<T extends FinderBranch>(
  index: BranchIndex<T>,
  query: string,
  limit = FINDER_RESULT_LIMIT,
): FinderResult<T> {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) {
    const groups: BranchGroup<T>[] = [];
    let left = limit;
    for (const group of groupBranches(index)) {
      if (left <= 0) break;
      const items = group.items.slice(0, left);
      left -= items.length;
      groups.push({ ...group, items });
    }
    return { groups, matched: index.branches.length, shown: limit - Math.max(0, left) };
  }

  const hits: { quality: number; rank: number }[] = [];
  for (let rank = 0; rank < index.lower.length; rank++) {
    const quality = matchQuality(index.lower[rank] ?? "", terms);
    if (quality >= 0) hits.push({ quality, rank });
  }
  hits.sort((a, b) => a.quality - b.quality || a.rank - b.rank);
  const items = hits
    .slice(0, limit)
    .map((hit) => index.branches[hit.rank])
    .filter((branch): branch is T => branch !== undefined);
  return {
    groups: items.length ? [{ key: "matches", label: "Matches", items }] : [],
    matched: hits.length,
    shown: items.length,
  };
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
