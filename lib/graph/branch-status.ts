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

export interface DescendantStatus {
  name: string;
  sha: string;
  tip: CommitNode;
  ahead: NonNullable<BranchDelta>;
  stale: boolean;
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
  const recent = new Map<string, ReturnType<typeof compareBranchDescendants>>();
  return {
    choices,
    defaultChoice: (defaultName ? refs.get(defaultName) : undefined) ?? choices[0],
    choice: (name: string) => refs.get(name),
    compare(baseSha: string) {
      const cached = recent.get(baseSha);
      const comparison = cached ?? compareBranchDescendants(choices, commits, children, baseSha);
      if (commits.size <= COMPARISON_CACHE_MAX_COMMITS && choices.length <= COMPARISON_CACHE_MAX_REFS) {
        recent.delete(baseSha);
        if (recent.size >= COMPARISON_CACHE_LIMIT) recent.delete(recent.keys().next().value!);
        recent.set(baseSha, comparison);
      }
      return comparison;
    },
  };
}

function walkFrom(start: string, next: (sha: string) => readonly string[] | undefined, shared?: ReadonlySet<string>) {
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length) {
    const sha = stack.pop()!;
    if (seen.has(sha) || shared?.has(sha)) continue;
    seen.add(sha);
    const neighbors = next(sha);
    if (neighbors) for (const neighbor of neighbors) stack.push(neighbor);
  }
  return seen;
}

function compareBranchDescendants(
  choices: readonly ComparisonBranch[],
  commits: ReadonlyMap<string, CommitNode>,
  children: ReadonlyMap<string, readonly string[]>,
  baseSha: string,
) {
  const descendants = walkFrom(baseSha, (sha) => children.get(sha));
  descendants.delete(baseSha);
  const branches = choices.filter((branch) => descendants.has(branch.sha));
  const branchTips = new Set(branches.map((branch) => branch.sha));
  const shared = walkFrom(baseSha, (sha) => commits.get(sha)?.parents);
  let completeBase = true;
  for (const sha of shared) {
    if (!commits.has(sha)) {
      completeBase = false;
      break;
    }
  }
  const counts = new Map<string, NonNullable<BranchDelta>>();
  const remember = (sha: string, ahead: NonNullable<BranchDelta>) => {
    counts.delete(sha);
    if (counts.size >= COUNT_CACHE_LIMIT) counts.delete(counts.keys().next().value!);
    counts.set(sha, ahead);
    return ahead;
  };

  function countUncached(sha: string): NonNullable<BranchDelta> {
    const exclusive = walkFrom(sha, (commit) => commits.get(commit)?.parents, shared);
    let count = 0;
    let exactCount = true;
    for (const commit of exclusive) {
      if (completeBase || descendants.has(commit)) count++;
      else exactCount = false;
      if (!commits.has(commit)) exactCount = false;
    }
    return exactCount ? exact(count) : { count, kind: "lower-bound" };
  }

  function countAhead(sha: string): NonNullable<BranchDelta> {
    const cached = counts.get(sha);
    if (cached) return remember(sha, cached);

    // A single-parent prefix is disjoint from everything below it. Reuse
    // counts at neighboring branch tips, shared forks, and merges.
    const prefix: string[] = [];
    let boundary = sha;
    while (!shared.has(boundary) && !counts.has(boundary)) {
      const parents = commits.get(boundary)?.parents;
      if (parents?.length !== 1) break;
      if (prefix.length >= commits.size) return remember(sha, countUncached(sha));
      prefix.push(boundary);
      boundary = parents[0]!;
    }

    const suffix = shared.has(boundary)
      ? exact(0)
      : counts.get(boundary) ?? remember(boundary, countUncached(boundary));
    let { count, kind } = suffix;
    for (let i = prefix.length - 1; i >= 0; i--) {
      const commit = prefix[i]!;
      if (completeBase || descendants.has(commit)) count++;
      else kind = "lower-bound";
      if (branchTips.has(commit) || (children.get(commit)?.length ?? 0) > 1) {
        remember(commit, { count, kind });
      }
    }
    return { count, kind };
  }

  return {
    count: branches.length,
    rows(offset: number, limit: number, now: number): DescendantStatus[] {
      return branches.slice(offset, offset + limit).map(({ name, sha }) => {
        const tip = commits.get(sha)!;
        return { name, sha, tip, stale: now - Date.parse(tip.date) > 30 * DAY_MS, ahead: countAhead(sha) };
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
  walk: Ancestry,
  opposite: Ancestry,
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
