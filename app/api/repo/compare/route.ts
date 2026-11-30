import type { CompareRequest, CompareResponse, CompareResult } from "@/lib/ingest/api";
import { readJsonBody } from "@/lib/ingest/body";
import { IngestError } from "@/lib/ingest/errors";
import { githubAuthForRequest, verifiedRepoMeta } from "@/lib/ingest/github/auth";
import { BRANCH_NAME, MAX_BATCH, SHA, compareBatch, compareCountsMany } from "@/lib/ingest/github/compare";
import { parseRepoInput } from "@/lib/ingest/github/parse";
import { errorResponse, jsonResponse } from "@/lib/ingest/respond";
import { countGitHubCalls } from "@/lib/github-app/http";

/**
 * Exact ahead/behind counts for branch tips against one base (COA-813).
 * With a server-held token and branch names, one GraphQL query answers the
 * whole batch and can also return each branch's recent commits. Otherwise each
 * pair is a diff-free REST compare. Same transient, no-logging posture as
 * /api/repo.
 *
 * POST /api/repo/compare  { repo, base: { sha, name? }, heads: [{ sha, name? }], withCommits? }
 */
export function POST(request: Request): Promise<Response> {
  return countGitHubCalls(() => handle(request));
}

function parse(body: unknown): CompareRequest {
  const input = body as Partial<CompareRequest> | null;
  const validName = (name: unknown) => name === undefined || (typeof name === "string" && BRANCH_NAME.test(name));
  const validRef = (ref: unknown): ref is { sha: string; name?: string } =>
    typeof ref === "object" && ref !== null && typeof (ref as { sha?: unknown }).sha === "string"
    && SHA.test((ref as { sha: string }).sha) && validName((ref as { name?: unknown }).name);
  if (!input || typeof input.repo !== "string" || !validRef(input.base) || !Array.isArray(input.heads)
    || input.heads.length === 0 || input.heads.length > MAX_BATCH || !input.heads.every(validRef)) {
    throw new IngestError("invalid-input", "Invalid comparison request.");
  }
  return { repo: input.repo, base: input.base, heads: input.heads, withCommits: input.withCommits === true };
}

async function handle(request: Request): Promise<Response> {
  try {
    const input = parse(await readJsonBody(request));
    const id = parseRepoInput(input.repo);
    const auth = await githubAuthForRequest(id, request);
    if (auth.accessToken) await verifiedRepoMeta(id, auth);
    const heads = input.heads.map((head) => head.sha);
    let results: CompareResult[] | null = null;
    const named = input.base.name !== undefined && input.heads.every((head) => head.name !== undefined);
    if (auth.accessToken && named) {
      try {
        results = await compareBatch(id, { sha: input.base.sha, name: input.base.name! },
          input.heads.map((head) => ({ sha: head.sha, name: head.name! })), input.withCommits === true, auth);
      } catch (error) {
        if (error instanceof IngestError && error.code === "rate-limited") throw error;
        results = null; // fall back to REST counts
      }
    }
    results ??= await compareCountsMany(id, input.base.sha, heads, auth);
    const body: CompareResponse = { results };
    return jsonResponse(body);
  } catch (error) {
    return errorResponse(error);
  }
}
