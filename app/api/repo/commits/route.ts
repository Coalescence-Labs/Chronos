import type { CommitsPageResponse } from "@/lib/ingest/api";
import { IngestError } from "@/lib/ingest/errors";
import { githubAuthForRequest, verifiedRepoMeta } from "@/lib/ingest/github/auth";
import { fetchCommitPage, validateCommitPage } from "@/lib/ingest/github/fetch";
import { parseRepoInput } from "@/lib/ingest/github/parse";
import { errorResponse, jsonResponse } from "@/lib/ingest/respond";
import { countGitHubCalls } from "@/lib/github-app/http";

/**
 * Commit-page backfill with a fresh user/visibility check before each
 * credentialed page,
 * client-driven, so 10k+ commit histories stream in pages instead of
 * blocking a single request. Same privacy posture as /api/repo.
 *
 * GET /api/repo/commits?repo=<owner/repo>&sha=<sha or ref>&page=<n>[&per_page=<1-100>]
 * (a small per_page loads just a branch tip and its recent history, COA-813)
 */

/** 40-hex sha or a ref name — no whitespace, no path traversal. */
const SHA_OR_REF = /^(?!.*\.\.)[\w./-]{1,255}$/;

export function GET(request: Request): Promise<Response> {
  return countGitHubCalls(() => handle(request));
}

async function handle(request: Request): Promise<Response> {
  const { searchParams } = new URL(request.url);
  try {
    const id = parseRepoInput(searchParams.get("repo") ?? "");
    const sha = searchParams.get("sha") ?? "";
    if (!SHA_OR_REF.test(sha)) {
      throw new IngestError("invalid-input", "Invalid commit or branch reference.");
    }
    const page = Number(searchParams.get("page") ?? "1");
    validateCommitPage(page);
    const perPage = Number(searchParams.get("per_page") ?? "100");
    const auth = await githubAuthForRequest(id, request);
    // A credentialed request (pool or user token) might reach a private repo,
    // so visibility is re-checked per page. Anonymous GitHub access cannot
    // read private repos at all — the page fetch itself 404s — so skipping
    // the check there halves the cost of every page against the shared
    // 60/hr anonymous budget without widening access.
    if (auth.accessToken) await verifiedRepoMeta(id, auth);

    const result = await fetchCommitPage(id, sha, page, auth, perPage);
    const body: CommitsPageResponse = {
      commits: result.commits,
      nextPage: result.hasMore ? page + 1 : null,
    };
    return jsonResponse(body);
  } catch (error) {
    return errorResponse(error);
  }
}
