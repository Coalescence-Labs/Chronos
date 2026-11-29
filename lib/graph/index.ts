/**
 * Pure graph layout over the normalized model. No DOM, no network, no
 * framework imports — enforced by lint rule and tests/boundaries.test.ts.
 */

export {
  DEFAULT_MAX_LANES,
  layoutGraph,
} from "./layout";
export {
  attributeBranches,
  branchLines,
  branchPriority,
  mergedBranchName,
  packShelves,
  pinnedLines,
} from "./lines";
export type { BranchAttribution, BranchLine } from "./lines";
export { stapleRole } from "./branch-roles";
export type { StapleRole } from "./branch-roles";
export { listActiveBranches } from "./active-branches";
export {
  FINDER_DEBOUNCE_MS,
  FINDER_DEBOUNCE_THRESHOLD,
  FINDER_RESULT_LIMIT,
  RAIL_RENDER_LIMIT,
  branchCountLabel,
  branchPrefix,
  fitRail,
  formatTipAge,
  groupBranches,
  indexBranches,
  matchQuality,
  searchBranches,
  searchDelay,
} from "./branch-finder";
export type { BranchGroup, BranchIndex, FinderResult, RailFit } from "./branch-finder";
export type { ActiveBranch, ActiveBranchKind } from "./active-branches";
export { applyGlance, canApplyGlance, resolveDefaultBranch } from "./glance";
export type { Capsule, GlanceFlags, GlanceResult } from "./glance";
export {
  commitIndex,
  pruneUnreachable,
  reachableFrom,
  reachableFromRefs,
} from "./reachability";
export type { PruneResult } from "./reachability";
export type {
  EdgeKind,
  GraphEdge,
  GraphLayout,
  LayoutOptions,
  OpenEdge,
  PlacedCommit,
} from "./layout";
export type { CommitNode, Ref, RefType, RepoHistory } from "./types";
