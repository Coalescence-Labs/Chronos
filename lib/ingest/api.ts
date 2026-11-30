import type { RepoHistory } from "@/lib/graph/types";
import type { IngestErrorCode } from "./errors";

/**
 * Wire contract between the BFF routes (app/api/repo/*) and the client
 * adapter (lib/ingest/client.ts). Both sides import from here so the shape
 * can't drift.
 */

export interface RepoResponse {
  repo: {
    owner: string;
    repo: string;
    defaultBranch: string;
    /** GitHub visibility — Agent beta is public-only until written ZDR. */
    private?: boolean;
  };
  history: RepoHistory;
  /** Next commit page of the default branch, or null when complete. */
  nextPage: number | null;
  referencesTruncated?: boolean;
  /** Signed in with a saved installation but no usable GitHub credential. */
  githubReconnectRequired?: boolean;
  /**
   * Activity-first branch discovery (COA-813). Present only when the server
   * flag is on; its presence switches the client to the new loader.
   */
  discovery?: RepoDiscovery;
}

/** A branch worth loading, from GitHub's activity feed or open pull requests. */
export interface BranchCandidate {
  name: string;
  /** Tip SHA as of the signal; the branch list or a lookup may supersede it. */
  sha: string;
  /** ISO time of the push (activity) or last PR update. */
  at: string;
  source: "activity" | "pull";
}

export interface RepoDiscovery {
  /** Newest first; activity candidates, then open-PR heads not seen in activity. */
  candidates: BranchCandidate[];
  /** Branches the activity feed shows deleted (newest event per branch). */
  deleted: string[];
  activity: "ok" | "unavailable";
  pulls: "ok" | "unavailable" | "skipped";
  /**
   * The server holds a GitHub token, so batched GraphQL comparisons are
   * available and the shared anonymous budget doesn't apply.
   */
  batch: boolean;
}

export interface CommitsPageResponse {
  commits: RepoHistory["commits"];
  nextPage: number | null;
}

/** POST /api/repo/compare body. Every SHA is 40-hex; names are only used by the batched path. */
export interface CompareRequest {
  repo: string;
  base: { sha: string; name?: string };
  heads: { sha: string; name?: string }[];
  /** Also return each head's recent commits so the graph can draw it (batched path only). */
  withCommits?: boolean;
}

export type CompareResult =
  | {
      /** The requested head SHA. */
      head: string;
      /** The branch's current tip when the batched path resolved it by name. */
      currentHead?: string;
      base: string;
      ahead: number;
      behind: number;
      mergeBase?: string;
      commits?: RepoHistory["commits"];
    }
  | { head: string; unavailable: true };

export interface CompareResponse {
  results: CompareResult[];
}

/** POST /api/repo/refs body: current tips for branch names (refresh revalidation). */
export interface RefsLookupRequest {
  repo: string;
  names: string[];
}

export interface RefsLookupResponse {
  /** `sha: null` = the branch is confirmed gone; absent = couldn't check. */
  refs: { name: string; sha: string | null }[];
}

export interface IngestErrorBody {
  error: {
    code: IngestErrorCode;
    message: string;
    retryAfterSeconds?: number;
  };
}
