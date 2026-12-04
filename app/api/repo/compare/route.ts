import type { CompareRequest, CompareResponse, CompareResult } from "@/lib/ingest/api";
import { readJsonBody } from "@/lib/ingest/body";
import { IngestError } from "@/lib/ingest/errors";
import { githubAuthForRequest, verifiedRepoMeta } from "@/lib/ingest/github/auth";
import { MAX_BATCH, SHA, compareBatch, compareCountsMany, isBranchName } from "@/lib/ingest/github/compare";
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

/**
 * SHAs are mandatory and strict. A name only enables the batched path, so an
 * unusable one is dropped (that head is counted by SHA) instead of failing
 * the whole request.
 */
function parse(body: unknown): CompareRequest {
  const input = body as Partial<CompareRequest> | null;
  const ref = (value: unknown): { sha: string; name?: string } | null => {
    const candidate = value as { sha?: unknown; name?: unknown } | null;
    if (typeof candidate !== "object" || candidate === null || typeof candidate.sha !== "string" || !SHA.test(candidate.sha)) return null;
    return isBranchName(candidate.name) ? { sha: candidate.sha, name: candidate.name } : { sha: candidate.sha };
  };
  const base = ref(input?.base);
  const heads = Array.isArray(input?.heads) ? input.heads.map(ref) : [];
  if (!input || typeof input.repo !== "string" || !base || heads.length === 0 || heads.length > MAX_BATCH
    || heads.some((head) => head === null)) {
    throw new IngestError("invalid-input", "Invalid comparison request.");
  }
  return { repo: input.repo, base, heads: heads as { sha: string; name?: string }[], withCommits: input.withCommits === true };
}

async function handle(request: Request): Promise<Response> {
  try {
    const input = parse(await readJsonBody(request));
    const id = parseRepoInput(input.repo);
    const auth = await githubAuthForRequest(id, request);
    if (auth.accessToken) await verifiedRepoMeta(id, auth);
    // Named heads can share one GraphQL query (token only); the rest are counted by SHA over REST.
    const batched = new Map<string, CompareResult>();
    const named = input.heads.filter((head): head is { sha: string; name: string } => head.name !== undefined);
    if (auth.accessToken && input.base.name !== undefined && named.length) {
      try {
        const answers = await compareBatch(id, { sha: input.base.sha, name: input.base.name }, named, input.withCommits === true, auth);
        answers.forEach((answer) => batched.set(answer.head, answer));
      } catch (error) {
        if (error instanceof IngestError && error.code === "rate-limited") throw error;
        // fall back to REST counts for every head
      }
    }
    const rest = input.heads.filter((head) => !batched.has(head.sha)).map((head) => head.sha);
    const counted = new Map((await compareCountsMany(id, input.base.sha, rest, auth)).map((result) => [result.head, result]));
    const results: CompareResult[] = input.heads.map((head) => batched.get(head.sha) ?? counted.get(head.sha)!);
    const body: CompareResponse = { results };
    return jsonResponse(body);
  } catch (error) {
    return errorResponse(error);
  }
}
