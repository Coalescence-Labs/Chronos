import type { RefsLookupRequest, RefsLookupResponse } from "@/lib/ingest/api";
import { readJsonBody } from "@/lib/ingest/body";
import { IngestError } from "@/lib/ingest/errors";
import { githubAuthForRequest, verifiedRepoMeta } from "@/lib/ingest/github/auth";
import { MAX_BATCH, isBranchName, lookupHeads } from "@/lib/ingest/github/compare";
import { parseRepoInput } from "@/lib/ingest/github/parse";
import { errorResponse, jsonResponse } from "@/lib/ingest/respond";
import { countGitHubCalls } from "@/lib/github-app/http";

/**
 * Current tips for named branches (COA-813). Refresh uses it to keep a
 * branch that fell out of the activity window instead of pruning it, and to
 * drop one only when GitHub confirms it's gone. `refs/heads/` is always
 * qualified, so a tag with the same name can't answer.
 *
 * POST /api/repo/refs  { repo, names: string[] }
 */
export function POST(request: Request): Promise<Response> {
  return countGitHubCalls(() => handle(request));
}

async function handle(request: Request): Promise<Response> {
  try {
    const input = (await readJsonBody(request)) as Partial<RefsLookupRequest> | null;
    if (!input || typeof input.repo !== "string" || !Array.isArray(input.names) || input.names.length === 0
      || input.names.length > MAX_BATCH) {
      throw new IngestError("invalid-input", "Invalid branch lookup.");
    }
    // A name git wouldn't accept can't be looked up; it's left unanswered ("couldn't check"), not rejected.
    const names = [...new Set(input.names.filter(isBranchName))];
    const id = parseRepoInput(input.repo);
    const auth = await githubAuthForRequest(id, request);
    if (names.length && auth.accessToken) await verifiedRepoMeta(id, auth);
    const body: RefsLookupResponse = { refs: names.length ? await lookupHeads(id, names, auth) : [] };
    return jsonResponse(body);
  } catch (error) {
    return errorResponse(error);
  }
}
