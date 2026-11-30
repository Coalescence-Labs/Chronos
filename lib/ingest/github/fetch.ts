import "server-only";
import type { CommitNode, Ref } from "@/lib/graph/types";
import { IngestError } from "../errors";
import { toBranchRefs, toCommitNode, toTagRefs } from "./map";
import type { GitHubCommitItem, GitHubRefItem } from "./map";
import type { RepoId } from "./parse";
import { githubFetch, githubResponseError } from "@/lib/github-app/http";

/**
 * Server-side GitHub REST fetchers — the upstream half of the BFF proxy
 * (decisions #3 + #7, docs/PRIVACY.md "Ingestion"). Binding posture:
 *
 * - Auth: optional Bearer token from the GitHub OAuth session (COA-202) or
 *   the optional server app-pool `GITHUB_TOKEN`. No token → anonymous public.
 * - Repo data is held in memory for the lifetime of the request and
 *   forwarded already stripped to the normalized model. Nothing is
 *   persisted and nothing here logs response content.
 * - One GitHub call per commit page, client-driven — large histories never
 *   block a single request (rate-limit/caching strategy beyond this is
 *   open decision #6 / COA-74).
 */

const API_BASE = "https://api.github.com";

export const COMMITS_PER_PAGE = 100;
/** Hard cap: 20k commits. Beyond this we refuse politely rather than crawl. */
export const MAX_COMMIT_PAGE = 200;
/** One page each of branches and tags; enough for v1's 60 req/hr budget. */
const REFS_PER_PAGE = 100;

export interface GitHubRequestAuth {
  /** Server-held token — never forwarded to the browser. */
  accessToken?: string;
  privateAccessVerified?: boolean;
  repoMeta?: RepoMeta;
  signal?: AbortSignal;
  /**
   * The signed-in user has a saved GitHub installation but no usable
   * credential (cookie lost before Vault, grant revoked): this request runs
   * on the shared budget and the UI should offer a one-click reconnect.
   */
  reconnectRequired?: boolean;
}

export function githubHeaders(auth?: GitHubRequestAuth): HeadersInit {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "chronos-branch-graph",
  };
  if (auth?.accessToken) {
    headers.Authorization = `Bearer ${auth.accessToken}`;
  }
  return headers;
}

async function githubGet(
  path: string,
  params: Record<string, string>,
  auth?: GitHubRequestAuth,
): Promise<Response> {
  const url = new URL(`${API_BASE}${path}`);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  const response = await githubFetch(url, {
    headers: githubHeaders(auth),
    cache: "no-store",
    signal: auth?.signal,
  });
  if (!response.ok) throw await githubResponseError(response);
  return response;
}

export interface RepoMeta {
  defaultBranch: string;
  private?: boolean;
}

export async function fetchRepoMeta(
  { owner, repo }: RepoId,
  auth?: GitHubRequestAuth,
): Promise<RepoMeta> {
  const response = await githubGet(`/repos/${owner}/${repo}`, {}, auth);
  const body = (await response.json()) as {
    default_branch?: string;
    private?: boolean;
  };
  if (typeof body.private !== "boolean" || typeof body.default_branch !== "string" || !body.default_branch) {
    throw new IngestError("upstream", "GitHub returned invalid repository metadata. Please try again.");
  }
  return {
    defaultBranch: body.default_branch ?? "main",
    private: body.private === true,
  };
}

export async function fetchRefs(
  id: RepoId,
  auth?: GitHubRequestAuth,
): Promise<{ refs: Ref[]; truncated: boolean }> {
  const { owner, repo } = id;
  const perPage = { per_page: String(REFS_PER_PAGE) };
  const [branchesResponse, tagsResponse] = await Promise.all([
    githubGet(`/repos/${owner}/${repo}/branches`, perPage, auth),
    githubGet(`/repos/${owner}/${repo}/tags`, perPage, auth),
  ]);
  const branches = await branchesResponse.json() as GitHubRefItem[];
  const tags = await tagsResponse.json() as GitHubRefItem[];
  return {
    refs: [...toBranchRefs(branches), ...toTagRefs(tags)],
    truncated: [branchesResponse, tagsResponse].some((response) => /rel="next"/.test(response.headers.get("link") ?? "")),
  };
}

export interface CommitPage {
  commits: CommitNode[];
  hasMore: boolean;
}

export async function fetchCommitPage(
  id: RepoId,
  sha: string,
  page: number,
  auth?: GitHubRequestAuth,
  perPage: number = COMMITS_PER_PAGE,
): Promise<CommitPage> {
  validateCommitPage(page);
  if (!Number.isInteger(perPage) || perPage < 1 || perPage > COMMITS_PER_PAGE) {
    throw new IngestError("invalid-input", "Page size must be between 1 and 100.");
  }

  const { owner, repo } = id;
  const url = new URL(`${API_BASE}/repos/${owner}/${repo}/commits`);
  url.searchParams.set("sha", sha);
  url.searchParams.set("per_page", String(perPage));
  url.searchParams.set("page", String(page));
  const response = await githubFetch(url, {
    headers: githubHeaders(auth),
    cache: "no-store",
    signal: auth?.signal,
  });

  // 409 = empty repository: a valid history with zero commits, not an error.
  if (response.status === 409) return { commits: [], hasMore: false };
  if (!response.ok) throw await githubResponseError(response);

  const items = (await response.json()) as GitHubCommitItem[];
  const link = response.headers.get("link") ?? "";
  return { commits: items.map(toCommitNode), hasMore: /rel="next"/.test(link) };
}

export function validateCommitPage(page: number): void {
  if (!Number.isInteger(page) || page < 1) {
    throw new IngestError("invalid-input", "Page must be a positive integer.");
  }
  if (page > MAX_COMMIT_PAGE) {
    throw new IngestError(
      "too-large",
      `This history is very large; Chronos currently shows the most recent ${
        MAX_COMMIT_PAGE * COMMITS_PER_PAGE
      } commits per branch.`,
    );
  }

}
