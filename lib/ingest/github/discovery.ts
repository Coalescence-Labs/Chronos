import "server-only";
import type { BranchCandidate, RepoDiscovery } from "@/lib/ingest/api";
import { IngestError } from "@/lib/ingest/errors";
import { githubFetch, githubResponseError } from "@/lib/github-app/http";
import { githubHeaders, type GitHubRequestAuth } from "./fetch";
import type { RepoId } from "./parse";

/**
 * Activity-first branch discovery (COA-813). GitHub's /branches endpoint is
 * alphabetical with no sort, so on large repos its first page is the wrong
 * branches. The activity feed lists ref updates newest first; open pull
 * requests are the fallback. Both are optional: a 403/404 disables only that
 * source (the GitHub App holds no Pull requests permission by design).
 *
 * Privacy (docs/PRIVACY.md, COA-813 pre-flight): only ref, SHAs, time and
 * event type survive; actor data and PR content never leave this module.
 */

/** Server flag. Off: /api/repo omits `discovery` and the client keeps the old loader. */
export function activityLoadingEnabled(): boolean {
  return process.env.CHRONOS_ACTIVITY_LOADING === "1";
}

const API_BASE = "https://api.github.com";
const ZERO_SHA = "0".repeat(40);
const SHA = /^[0-9a-f]{40}$/;
const HEADS = "refs/heads/";
/** Below this many live candidates from activity, also ask open pull requests. */
export const DISCOVERY_TARGET = 25;

/** The fields we keep from an activity event. Everything else is dropped unread. */
export interface ActivityEvent {
  ref: string;
  after: string;
  timestamp: string;
  activity_type: string;
}

interface PullItem {
  updated_at: string;
  head: { ref: string; sha: string; repo: { full_name: string } | null };
}

/**
 * Newest event per branch decides it: a deletion (or an all-zero `after`)
 * marks it deleted, anything else makes it a candidate at that SHA.
 * Expects GitHub's newest-first order; tags and the default branch are skipped.
 */
export function reduceActivity(events: readonly ActivityEvent[], defaultBranch: string) {
  const seen = new Set<string>();
  const candidates: BranchCandidate[] = [];
  const deleted: string[] = [];
  for (const event of events) {
    if (typeof event.ref !== "string" || !event.ref.startsWith(HEADS)) continue;
    const name = event.ref.slice(HEADS.length);
    if (!name || name === defaultBranch || seen.has(name)) continue;
    seen.add(name);
    if (event.activity_type === "branch_deletion" || event.after === ZERO_SHA) {
      deleted.push(name);
    } else if (SHA.test(event.after)) {
      candidates.push({ name, sha: event.after, at: event.timestamp, source: "activity" });
    }
  }
  return { candidates, deleted };
}

/** Same-repo open PR heads not already known, newest update first. */
export function pullCandidates(pulls: readonly PullItem[], id: RepoId, known: Set<string>, defaultBranch: string) {
  const fullName = `${id.owner}/${id.repo}`.toLowerCase();
  const out: BranchCandidate[] = [];
  for (const pull of pulls) {
    const { ref, sha, repo } = pull.head ?? {};
    if (!repo || repo.full_name?.toLowerCase() !== fullName) continue;
    if (!ref || ref === defaultBranch || known.has(ref) || !SHA.test(sha)) continue;
    known.add(ref);
    out.push({ name: ref, sha, at: pull.updated_at, source: "pull" });
  }
  return out;
}

async function optionalGet<T>(path: string, params: Record<string, string>, auth?: GitHubRequestAuth): Promise<T | null> {
  const url = new URL(`${API_BASE}${path}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  try {
    const response = await githubFetch(url, { headers: githubHeaders(auth), cache: "no-store", signal: auth?.signal });
    if (response.ok) return (await response.json()) as T;
    const error = await githubResponseError(response);
    // Rate limits end the whole load; anything else just disables this source.
    if (error.code === "rate-limited") throw error;
    return null;
  } catch (error) {
    if (error instanceof IngestError && error.code === "rate-limited") throw error;
    if (auth?.signal?.aborted) throw error;
    return null;
  }
}

export async function discoverBranches(id: RepoId, defaultBranch: string, auth?: GitHubRequestAuth): Promise<RepoDiscovery> {
  const { owner, repo } = id;
  const activity = await optionalGet<ActivityEvent[]>(`/repos/${owner}/${repo}/activity`, { per_page: "100" }, auth);
  const reduced = Array.isArray(activity) ? reduceActivity(activity, defaultBranch) : { candidates: [], deleted: [] };
  const discovery: RepoDiscovery = {
    candidates: reduced.candidates,
    deleted: reduced.deleted,
    activity: Array.isArray(activity) ? "ok" : "unavailable",
    pulls: "skipped",
    batch: Boolean(auth?.accessToken),
  };
  if (reduced.candidates.length >= DISCOVERY_TARGET) return discovery;

  const pulls = await optionalGet<PullItem[]>(`/repos/${owner}/${repo}/pulls`, {
    state: "open", sort: "updated", direction: "desc", per_page: "100",
  }, auth);
  if (!Array.isArray(pulls)) return { ...discovery, pulls: "unavailable" };
  const known = new Set([...reduced.candidates.map((c) => c.name), ...reduced.deleted]);
  return { ...discovery, pulls: "ok", candidates: [...reduced.candidates, ...pullCandidates(pulls, id, known, defaultBranch)] };
}
