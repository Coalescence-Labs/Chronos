import { resolveDefaultBranch } from "./glance";
import { branchPriority } from "./lines";
import { commitIndex } from "./reachability";
import type { ActiveBranchKind } from "./active-branches";
import type { CommitNode, Ref, RepoHistory } from "./types";

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_WALK = 1;
const COMPARISON_CACHE_LIMIT = 3;
const COMPARISON_CACHE_MAX_COMMITS = 25_000;
const COMPARISON_CACHE_MAX_REFS = 5_000;
const COUNT_CACHE_LIMIT = 200;

export type BranchDelta = { count: number; kind: "exact" | "lower-bound" } | null;

export interface BranchStatus {
  name: string;
  sha: string;
  isDefault: boolean;
  tip: CommitNode | undefined;
  stale: boolean;
  merged: boolean | null;
  ahead: BranchDelta;
  behind: BranchDelta;
}

export interface ComparisonBranch {
  name: string;
  sha: string;
  kind: ActiveBranchKind;
}

type BranchCounts = Pick<BranchStatus, "ahead" | "behind">;
type CountedBranch = BranchCounts & { exclusivePrefix: boolean };
export type LineageStatus = Pick<BranchStatus, "name" | "sha" | "tip" | "stale"> & BranchCounts;

export interface DeltaPart {
  text: string;
  /** Loaded history can't settle this side, so the count is withheld. */
  unknown?: boolean;
}

/** The count is a minimum or unknown because loaded history has gaps. */
export function isPartialDelta(delta: BranchDelta) {
  return delta === null || delta.kind === "lower-bound";
}

/**
 * One reading of a branch against its comparison: only the sides that
 * differ, in a single format. An exact zero is omitted. A lower bound reads
 * "3+". A side the loaded history can't count says so rather than vanishing,
 * so "1+ behind" never hides an uncounted "ahead".
 */
export function describeDeltas(ahead: BranchDelta, behind: BranchDelta): DeltaPart[] {
  const sides = [["ahead", ahead], ["behind", behind]] as const;
  const parts: DeltaPart[] = [];
  let unknown = 0;
  for (const [direction, delta] of sides) {
    if (delta === null || (delta.kind === "lower-bound" && delta.count === 0)) {
      unknown++;
      parts.push({ text: `${direction} unknown`, unknown: true });
    } else if (delta.count > 0) {
      const count = delta.count.toLocaleString("en-US");
      parts.push({ text: `${count}${delta.kind === "lower-bound" ? "+" : ""} ${direction}` });
    }
  }
  if (unknown === 2) return [{ text: "Counts need more history", unknown: true }];
  return parts.length ? parts : [{ text: "Same history" }];
}

export function indexBranchComparison(history: RepoHistory, defaultBranch?: string) {
  const commits = commitIndex(history.commits);
  const children = new Map<string, string[]>();
  for (const commit of commits.values()) {
    for (const parent of commit.parents) {
      const list = children.get(parent);
      if (list) list.push(commit.sha);
      else children.set(parent, [commit.sha]);
    }
  }
  const resolved = resolveDefaultBranch(history);
  const defaultName = defaultBranch ?? resolved?.name;
  const refs = new Map<string, ComparisonBranch>();
  const addBranch = (name: string, sha: string) => {
    if (refs.has(name)) return;
    const kind = name === defaultName ? "default" : branchPriority(name) === 1 ? "staging" : "open";
    refs.set(name, { name, sha, kind });
  };
  for (const ref of history.refs) {
    if (ref.type === "branch") addBranch(ref.name, ref.sha);
  }
  const head = history.refs.find((ref) => ref.type === "head");
  // The API may provide the default name even if its ref page was truncated.
  if (defaultName && head) addBranch(defaultName, head.sha);
  const rank = { default: 0, staging: 1, open: 2 };
  const dates = new Map<string, number>();
  for (const { sha } of refs.values()) {
    if (dates.has(sha)) continue;
    const date = Date.parse(commits.get(sha)?.date ?? "");
    dates.set(sha, Number.isFinite(date) ? date : -Infinity);
  }
  const choices = [...refs.values()].sort((a, b) =>
    rank[a.kind] - rank[b.kind] || dates.get(b.sha)! - dates.get(a.sha)! || a.name.localeCompare(b.name),
  );
  const recent = new Map<string, ReturnType<typeof compareBranchLineage>>();
  return {
    choices,
    defaultChoice: (defaultName ? refs.get(defaultName) : undefined) ?? choices[0],
    choice: (name: string) => refs.get(name),
    compare(baseSha: string) {
      const cached = recent.get(baseSha);
      const comparison = cached ?? compareBranchLineage(choices, commits, children, baseSha);
      if (commits.size <= COMPARISON_CACHE_MAX_COMMITS && choices.length <= COMPARISON_CACHE_MAX_REFS) {
        recent.delete(baseSha);
        if (recent.size >= COMPARISON_CACHE_LIMIT) recent.delete(recent.keys().next().value!);
        recent.set(baseSha, comparison);
      }
      return comparison;
    },
  };
}

function walkFrom(starts: Iterable<string>, next: (sha: string) => readonly string[] | undefined) {
  const seen = new Set<string>();
  const stack = [...starts];
  while (stack.length) {
    const sha = stack.pop()!;
    if (seen.has(sha)) continue;
    seen.add(sha);
    const neighbors = next(sha);
    if (neighbors) for (const neighbor of neighbors) stack.push(neighbor);
  }
  return seen;
}

function summarizeWalk(
  visited: ReadonlySet<string>,
  parentsOf: (sha: string) => readonly string[] | undefined,
  base?: ReadonlySet<string>,
) {
  let shared = 0;
  let incomplete = false;
  let terminal: string | null | undefined;
  for (const sha of visited) {
    if (base?.has(sha)) shared++;
    const parents = parentsOf(sha);
    if (!parents?.length) terminal = terminal === undefined ? sha : null;
    if (!parents) incomplete = true;
  }
  return { size: visited.size, incomplete, terminal, shared };
}

function compareBranchLineage(
  choices: readonly ComparisonBranch[],
  commits: ReadonlyMap<string, CommitNode>,
  children: ReadonlyMap<string, readonly string[]>,
  baseSha: string,
) {
  const parentsOf = (sha: string) => commits.get(sha)?.parents;
  const baseAncestors = walkFrom([baseSha], parentsOf);
  // Every tip reached from a base ancestor has a proven connection to the base.
  const lineage = walkFrom(baseAncestors, (sha) => children.get(sha));
  const branches = choices.filter((branch) => branch.sha !== baseSha && lineage.has(branch.sha));
  const branchTips = new Set(branches.map((branch) => branch.sha));
  const base = summarizeWalk(baseAncestors, parentsOf);
  const baseDistances = new Map<string, number>();
  let ancestor = baseSha;
  while (!baseDistances.has(ancestor)) {
    baseDistances.set(ancestor, baseDistances.size);
    const parents = parentsOf(ancestor);
    if (parents?.length !== 1) break;
    ancestor = parents[0]!;
  }
  const counts = new Map<string, CountedBranch>();
  const remember = (sha: string, deltas: CountedBranch) => {
    counts.delete(sha);
    if (counts.size >= COUNT_CACHE_LIMIT) counts.delete(counts.keys().next().value!);
    counts.set(sha, deltas);
    return deltas;
  };

  function countUncached(sha: string): CountedBranch {
    const distance = baseDistances.get(sha);
    if (distance !== undefined) {
      return {
        ahead: exact(0),
        behind: exact(distance),
        exclusivePrefix: !base.incomplete || distance === 0 || typeof base.terminal === "string",
      };
    }

    const visited = walkFrom([sha], parentsOf);
    const walk = summarizeWalk(visited, parentsOf, baseAncestors);
    const reachesBase = visited.has(baseSha);
    const baseReaches = baseAncestors.has(sha);
    const sharedBoundary = walk.incomplete && typeof walk.terminal === "string" && walk.terminal === base.terminal;
    return {
      ahead: exclusiveCount(walk, base, walk.shared, baseReaches ? "ancestor" : reachesBase ? "descendant" : "unknown", sharedBoundary),
      behind: exclusiveCount(base, walk, walk.shared, reachesBase ? "ancestor" : baseReaches ? "descendant" : "unknown", sharedBoundary),
      exclusivePrefix: !base.incomplete || reachesBase || sharedBoundary,
    };
  }

  function countBranch(sha: string): CountedBranch {
    const cached = counts.get(sha);
    if (cached) return remember(sha, cached);

    // A single-parent prefix is disjoint from everything below it. Reuse
    // counts at neighboring branch tips, shared forks, and merges.
    const prefix: string[] = [];
    let boundary = sha;
    while (!baseAncestors.has(boundary) && !counts.has(boundary)) {
      const parents = parentsOf(boundary);
      if (parents?.length !== 1) break;
      if (prefix.length >= commits.size) return remember(sha, countUncached(sha));
      prefix.push(boundary);
      boundary = parents[0]!;
    }

    const suffix = counts.get(boundary) ?? remember(boundary, countUncached(boundary));
    let { ahead } = suffix;
    const { behind, exclusivePrefix } = suffix;
    for (let i = prefix.length - 1; i >= 0; i--) {
      const commit = prefix[i]!;
      ahead = exclusivePrefix
        ? ahead && { ...ahead, count: ahead.count + 1 }
        : ahead?.count ? { count: ahead.count, kind: "lower-bound" } : null;
      if (branchTips.has(commit) || (children.get(commit)?.length ?? 0) > 1) {
        remember(commit, { ahead, behind, exclusivePrefix });
      }
    }
    return { ahead, behind, exclusivePrefix };
  }

  return {
    count: branches.length,
    rows(offset: number, limit: number, now: number): LineageStatus[] {
      return branches.slice(offset, offset + limit).map(({ name, sha }) => {
        const tip = commits.get(sha);
        const { ahead, behind } = countBranch(sha);
        return { name, sha, tip, stale: tip !== undefined && now - Date.parse(tip.date) > 30 * DAY_MS, ahead, behind };
      });
    },
  };
}

interface AncestryNode {
  parents?: AncestryNode[];
  reachableFromDefault: boolean;
  lastWalk: number;
}

interface Ancestry {
  size: number;
  shared: number;
  incomplete: boolean;
  terminal: AncestryNode | null;
}

function ancestryIndex(bySha: Map<string, CommitNode>) {
  const nodes = new Map<string, AncestryNode>();
  const nodeFor = (sha: string) => {
    let node = nodes.get(sha);
    if (!node) {
      node = { reachableFromDefault: false, lastWalk: 0 };
      nodes.set(sha, node);
    }
    return node;
  };
  for (const [sha, commit] of bySha) {
    nodeFor(sha).parents = commit.parents.map(nodeFor);
  }
  return nodeFor;
}

function ancestry(tip: AncestryNode, walk: number): Ancestry {
  let size = 0;
  let shared = 0;
  let incomplete = false;
  let terminal: AncestryNode | null | undefined;
  const stack = [tip];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.lastWalk === walk) continue;
    node.lastWalk = walk;
    if (walk === DEFAULT_WALK) node.reachableFromDefault = true;
    if (node.reachableFromDefault) shared++;
    size++;
    if (!node.parents?.length) terminal = terminal === undefined ? node : null;
    if (!node.parents) incomplete = true;
    else for (const parent of node.parents) stack.push(parent);
  }
  return { size, shared, incomplete, terminal: terminal ?? null };
}

function exact(count: number): NonNullable<BranchDelta> {
  return { count, kind: "exact" };
}

function exclusiveCount(
  walk: Pick<Ancestry, "size" | "incomplete">,
  opposite: Pick<Ancestry, "incomplete">,
  shared: number,
  relation: "ancestor" | "descendant" | "unknown",
  sharedBoundary: boolean,
): BranchDelta {
  // A known path to the tip makes its entire history shared, even past a gap.
  if (relation === "ancestor") return exact(0);
  if (opposite.incomplete && !sharedBoundary) {
    // With incomplete opposite ancestry, loaded set difference can overcount.
    // A tip that reaches the other tip is necessarily absent from its ancestry.
    return relation === "descendant" ? { count: 1, kind: "lower-bound" } : null;
  }
  const count = walk.size - shared;
  return walk.incomplete && !sharedBoundary
    ? { count, kind: "lower-bound" }
    : exact(count);
}

export function branchStatus(
  history: RepoHistory,
  now: number,
  defaultBranch?: string,
): { defaultName?: string; branches: BranchStatus[] } {
  const refs = new Map<string, Ref>();
  for (const ref of history.refs) {
    if (ref.type === "branch" && !refs.has(ref.name)) refs.set(ref.name, ref);
  }
  const bySha = commitIndex(history.commits);
  // The API name may be outside the loaded ref inventory. HEAD is taken
  // from the default commit page, so it is a better fallback than main.
  const resolved = defaultBranch
    ? {
        name: defaultBranch,
        tipSha: refs.get(defaultBranch)?.sha ?? history.refs.find((ref) => ref.type === "head")?.sha,
      }
    : resolveDefaultBranch(history);
  const nodeFor = ancestryIndex(bySha);
  const defaultTip = resolved?.tipSha === undefined ? undefined : nodeFor(resolved.tipSha);
  const defaultWalk = defaultTip === undefined ? undefined : ancestry(defaultTip, DEFAULT_WALK);
  let walkId = DEFAULT_WALK;
  const comparisons = new Map<string, Pick<BranchStatus, "ahead" | "behind" | "merged">>();
  const branches = Array.from(refs.values(), (ref): BranchStatus => {
    let facts = comparisons.get(ref.sha);
    if (!facts) {
      if (defaultWalk === undefined || defaultTip === undefined) {
        facts = { ahead: null, behind: null, merged: null };
      } else if (ref.sha === resolved?.tipSha) {
        facts = { ahead: exact(0), behind: exact(0), merged: true };
      } else {
        const tip = nodeFor(ref.sha);
        const walk = ancestry(tip, ++walkId);
        const reachesDefault = defaultTip.lastWalk === walkId;
        const defaultReaches = tip.reachableFromDefault;
        // If all paths end at the same single missing parent, its unseen
        // ancestors are shared and cannot contain any of its loaded descendants.
        const sharedBoundary = walk.incomplete && walk.terminal !== null && walk.terminal === defaultWalk.terminal;
        facts = {
          ahead: exclusiveCount(walk, defaultWalk, walk.shared,
            defaultReaches ? "ancestor" : reachesDefault ? "descendant" : "unknown", sharedBoundary),
          behind: exclusiveCount(defaultWalk, walk, walk.shared,
            reachesDefault ? "ancestor" : defaultReaches ? "descendant" : "unknown", sharedBoundary),
          merged: defaultReaches || (!defaultWalk.incomplete || reachesDefault || sharedBoundary ? false : null),
        };
      }
      comparisons.set(ref.sha, facts);
    }
    const tip = bySha.get(ref.sha);
    return {
      name: ref.name,
      sha: ref.sha,
      isDefault: ref.name === resolved?.name,
      tip,
      stale: tip !== undefined && now - Date.parse(tip.date) > 30 * DAY_MS,
      ...facts,
    };
  });

  const rank = (branch: BranchStatus) => {
    if (branch.isDefault) return 0;
    if (/^(develop|dev|development)$/i.test(branch.name)) return 1;
    return 2;
  };
  const date = (branch: BranchStatus) => {
    const time = branch.tip ? Date.parse(branch.tip.date) : NaN;
    return Number.isFinite(time) ? time : -Infinity;
  };
  branches.sort((a, b) => rank(a) - rank(b) || date(b) - date(a) || a.name.localeCompare(b.name));
  return { defaultName: resolved?.name, branches };
}
