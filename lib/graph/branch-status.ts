import { resolveDefaultBranch } from "./glance";
import { commitIndex } from "./reachability";
import type { CommitNode, Ref, RepoHistory } from "./types";

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_WALK = 1;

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

function exact(count: number): BranchDelta {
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
  return walk.incomplete && (!sharedBoundary || shared === 1)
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
