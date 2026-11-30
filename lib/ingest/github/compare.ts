import "server-only";
import type { CommitNode } from "@/lib/graph/types";
import type { CompareResult } from "@/lib/ingest/api";
import { IngestError } from "@/lib/ingest/errors";
import { githubFetch, githubResponseError } from "@/lib/github-app/http";
import { githubHeaders, type GitHubRequestAuth } from "./fetch";
import type { RepoId } from "./parse";

/**
 * Exact ahead/behind counts and branch-tip lookups (COA-813).
 *
 * - REST compare is requested as `page=2&per_page=1`: page 1 of a GitHub
 *   compare carries every changed file with its patch (hundreds of KB,
 *   sometimes past our 5 MB cap); page 2 carries the counts and merge base
 *   with no files. Verified live 2026-11-29.
 * - With a token, one GraphQL query compares up to 25 branches and returns
 *   their tips, at about one point. Ref names travel as variables only.
 */

const API_BASE = "https://api.github.com";
export const SHA = /^[0-9a-f]{40}$/;
/**
 * Git's ref-format rules for a branch name (git check-ref-format): any
 * printable character except space and `~^:?*[\`; no `..`, `@{`, `//`,
 * leading or trailing `/`, trailing `.`, `.lock` suffix or `.`-led component.
 * Names like `fix/#141405` are valid. They travel only as GraphQL variables
 * or encoded path segments, never as query text.
 */
export function isBranchName(name: unknown): name is string {
  if (typeof name !== "string" || name.length === 0 || name.length > 255) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return false;
  if (name.includes("..") || name.includes("@{") || name.includes("//") || name === "@") return false;
  if (name.startsWith("/") || name.endsWith("/") || name.endsWith(".") || name.endsWith(".lock")) return false;
  return name.split("/").every((part) => part.length > 0 && !part.startsWith("."));
}
export const MAX_BATCH = 25;
const CONCURRENCY = 6;
/** Recent commits per branch returned with a batched comparison, so the graph can draw it. */
const BATCH_COMMITS = 20;

/** Runs `task` over `items` with at most `limit` in flight, preserving order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await task(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Count failures are per-pair; only a rate limit or an abort ends the request. */
function fatal(error: unknown, auth?: GitHubRequestAuth): boolean {
  return (error instanceof IngestError && error.code === "rate-limited") || Boolean(auth?.signal?.aborted);
}

export async function compareCounts(id: RepoId, base: string, head: string, auth?: GitHubRequestAuth): Promise<CompareResult> {
  const url = new URL(`${API_BASE}/repos/${id.owner}/${id.repo}/compare/${base}...${head}`);
  url.searchParams.set("per_page", "1");
  url.searchParams.set("page", "2");
  try {
    const response = await githubFetch(url, { headers: githubHeaders(auth), cache: "no-store", signal: auth?.signal });
    if (!response.ok) {
      const error = await githubResponseError(response);
      if (fatal(error, auth)) throw error;
      return { head, unavailable: true };
    }
    const body = (await response.json()) as { ahead_by?: unknown; behind_by?: unknown; merge_base_commit?: { sha?: unknown } | null };
    if (typeof body.ahead_by !== "number" || typeof body.behind_by !== "number") return { head, unavailable: true };
    const mergeBase = body.merge_base_commit?.sha;
    return {
      head, base, ahead: body.ahead_by, behind: body.behind_by,
      ...(typeof mergeBase === "string" && SHA.test(mergeBase) ? { mergeBase } : {}),
    };
  } catch (error) {
    if (fatal(error, auth)) throw error;
    return { head, unavailable: true };
  }
}

export function compareCountsMany(id: RepoId, base: string, heads: readonly string[], auth?: GitHubRequestAuth) {
  return mapLimit(heads, CONCURRENCY, (head) => compareCounts(id, base, head, auth));
}

// ───────────────────────── GraphQL ─────────────────────────

interface GraphCommit {
  oid?: string;
  authoredDate?: string;
  messageHeadline?: string;
  author?: { name?: string | null } | null;
  parents?: { nodes?: { oid?: string }[] };
}

const COMMIT_FIELDS = "oid authoredDate messageHeadline author { name } parents(first: 10) { nodes { oid } }";

function toNode(commit: GraphCommit | null | undefined): CommitNode | null {
  if (!commit?.oid || !SHA.test(commit.oid)) return null;
  return {
    sha: commit.oid,
    parents: (commit.parents?.nodes ?? []).map((parent) => parent.oid).filter((oid): oid is string => typeof oid === "string"),
    author: commit.author?.name ?? "unknown",
    date: commit.authoredDate ?? "",
    message: commit.messageHeadline ?? "",
  };
}

async function graphql<T>(query: string, variables: Record<string, string>, auth: GitHubRequestAuth): Promise<T> {
  const response = await githubFetch(`${API_BASE}/graphql`, {
    method: "POST",
    headers: { ...githubHeaders(auth), "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
    cache: "no-store",
    signal: auth.signal,
  });
  if (!response.ok) throw await githubResponseError(response);
  const body = (await response.json()) as { data?: T | null };
  if (!body.data) throw new IngestError("upstream", "GitHub's GraphQL API returned no data.");
  return body.data;
}

interface BatchHead { sha: string; name: string }

/**
 * One GraphQL query comparing `heads` (by branch name) against the `base`
 * branch. A pair whose base moved since the client captured `baseSha` is
 * returned unavailable rather than published with the wrong counts.
 */
export async function compareBatch(
  id: RepoId,
  base: { sha: string; name: string },
  heads: readonly BatchHead[],
  withCommits: boolean,
  auth: GitHubRequestAuth,
): Promise<CompareResult[]> {
  const variables: Record<string, string> = { owner: id.owner, repo: id.repo, base: `refs/heads/${base.name}` };
  const params = ["$owner: String!", "$repo: String!", "$base: String!"];
  const fields = heads.map((head, index) => {
    variables[`h${index}`] = `refs/heads/${head.name}`;
    params.push(`$h${index}: String!`);
    const commits = withCommits ? ` commits(last: ${BATCH_COMMITS}) { nodes { ${COMMIT_FIELDS} } }` : "";
    return `c${index}: compare(headRef: $h${index}) { aheadBy behindBy baseTarget { oid } headTarget { ... on Commit { ${COMMIT_FIELDS} } }${commits} }`;
  });
  const query = `query(${params.join(", ")}) { repository(owner: $owner, name: $repo) { ref(qualifiedName: $base) { ${fields.join(" ")} } } }`;
  type Comparison = {
    aheadBy?: number; behindBy?: number; baseTarget?: { oid?: string } | null;
    headTarget?: GraphCommit | null; commits?: { nodes?: GraphCommit[] } | null;
  } | null;
  const data = await graphql<{ repository?: { ref?: Record<string, Comparison> | null } | null }>(query, variables, auth);
  const ref = data.repository?.ref;
  if (!ref) throw new IngestError("not-found", "The comparison branch no longer exists.");
  return heads.map((head, index): CompareResult => {
    const comparison = ref[`c${index}`];
    const tip = toNode(comparison?.headTarget);
    if (!comparison || !tip || comparison.baseTarget?.oid !== base.sha
      || typeof comparison.aheadBy !== "number" || typeof comparison.behindBy !== "number") {
      return { head: head.sha, unavailable: true };
    }
    // GitHub lists comparison commits oldest first; the model is newest first, tip leading.
    const commits = withCommits
      ? [tip, ...(comparison.commits?.nodes ?? []).map(toNode).filter((node): node is CommitNode => node !== null).reverse()]
      : undefined;
    return {
      head: head.sha, base: base.sha, ahead: comparison.aheadBy, behind: comparison.behindBy,
      ...(tip.sha !== head.sha ? { currentHead: tip.sha } : {}),
      ...(commits ? { commits: dedupe(commits) } : {}),
    };
  });
}

function dedupe(commits: CommitNode[]): CommitNode[] {
  const seen = new Set<string>();
  return commits.filter((commit) => !seen.has(commit.sha) && Boolean(seen.add(commit.sha)));
}

// ───────────────────────── branch tip lookups (refresh) ─────────────────────────

/** Current tips by branch name; `null` = confirmed deleted, absent = couldn't check. */
export async function lookupHeads(id: RepoId, names: readonly string[], auth?: GitHubRequestAuth) {
  if (auth?.accessToken) {
    try {
      const variables: Record<string, string> = { owner: id.owner, repo: id.repo };
      const params = ["$owner: String!", "$repo: String!"];
      const fields = names.map((name, index) => {
        variables[`n${index}`] = `refs/heads/${name}`;
        params.push(`$n${index}: String!`);
        return `r${index}: ref(qualifiedName: $n${index}) { target { oid } }`;
      });
      const data = await graphql<{ repository?: Record<string, { target?: { oid?: string } } | null> | null }>(
        `query(${params.join(", ")}) { repository(owner: $owner, name: $repo) { ${fields.join(" ")} } }`, variables, auth);
      if (data.repository) {
        return names.map((name, index) => {
          const oid = data.repository![`r${index}`]?.target?.oid;
          return { name, sha: typeof oid === "string" && SHA.test(oid) ? oid : null };
        });
      }
    } catch (error) {
      if (fatal(error, auth)) throw error;
      // fall through to REST
    }
  }
  const found = await mapLimit(names, CONCURRENCY, async (name) => {
    const path = name.split("/").map(encodeURIComponent).join("/");
    try {
      const response = await githubFetch(`${API_BASE}/repos/${id.owner}/${id.repo}/git/ref/heads/${path}`, {
        headers: githubHeaders(auth), cache: "no-store", signal: auth?.signal,
      });
      if (response.status === 404) return { name, sha: null };
      if (!response.ok) {
        const error = await githubResponseError(response);
        if (fatal(error, auth)) throw error;
        return null;
      }
      const body = (await response.json()) as { ref?: string; object?: { sha?: string } };
      // A ref lookup can answer with a list when the name is a prefix; only an exact match counts.
      if (body.ref !== `refs/heads/${name}`) return { name, sha: null };
      return typeof body.object?.sha === "string" && SHA.test(body.object.sha) ? { name, sha: body.object.sha } : null;
    } catch (error) {
      if (fatal(error, auth)) throw error;
      return null;
    }
  });
  return found.filter((entry): entry is { name: string; sha: string | null } => entry !== null);
}
