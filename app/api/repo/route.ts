import type { RepoResponse } from "@/lib/ingest/api";
import { githubAuthForRequest, verifiedRepoMeta } from "@/lib/ingest/github/auth";
import { fetchCommitPage, fetchRefs } from "@/lib/ingest/github/fetch";
import { parseRepoInput } from "@/lib/ingest/github/parse";
import { errorResponse, jsonResponse } from "@/lib/ingest/respond";
import { activityLoadingEnabled, discoverBranches } from "@/lib/ingest/github/discovery";
import { countGitHubCalls } from "@/lib/github-app/http";

/**
 * BFF proxy entry point (decisions #3 + #7): resolves a repo URL to the
 * normalized model. Repo data transits this route transiently — nothing
 * is persisted or logged (docs/PRIVACY.md "Ingestion").
 *
 * Connected requests verify the user's repo access before minting a token for
 * the owner's GitHub App installation; otherwise they use the optional public
 * app-pool token or anonymous GitHub access.
 *
 * GET /api/repo?repo=<url or owner/repo>
 * → refs + the first commit page of the default branch; the client backfills
 *   further pages via /api/repo/commits so huge histories never block here.
 *   With CHRONOS_ACTIVITY_LOADING=1 it also returns `discovery`: recently
 *   active branches from GitHub's activity feed (COA-813).
 */
export function GET(request: Request): Promise<Response> {
  return countGitHubCalls(() => handle(request));
}

async function handle(request: Request): Promise<Response> {
  const { searchParams } = new URL(request.url);
  try {
    const id = parseRepoInput(searchParams.get("repo") ?? "");
    const auth = await githubAuthForRequest(id, request);
    const meta = await verifiedRepoMeta(id, auth);
    const [referencePage, firstPage, discovery] = await Promise.all([
      fetchRefs(id, auth),
      fetchCommitPage(id, meta.defaultBranch, 1, auth),
      activityLoadingEnabled() ? discoverBranches(id, meta.defaultBranch, auth) : undefined,
    ]);

    const tip = firstPage.commits[0];
    const body: RepoResponse = {
      repo: {
        ...id,
        defaultBranch: meta.defaultBranch,
        private: meta.private === true,
      },
      history: {
        commits: firstPage.commits,
        refs: tip ? [{ name: "HEAD", type: "head", sha: tip.sha }, ...referencePage.refs] : referencePage.refs,
      },
      nextPage: firstPage.hasMore ? 2 : null,
      ...(referencePage.truncated ? { referencesTruncated: true } : {}),
      ...(auth.reconnectRequired ? { githubReconnectRequired: true } : {}),
      ...(discovery ? { discovery } : {}),
    };
    return jsonResponse(body);
  } catch (error) {
    return errorResponse(error);
  }
}
