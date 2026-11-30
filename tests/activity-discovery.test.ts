import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GET as getRepo } from "@/app/api/repo/route";
import { POST as postCompare } from "@/app/api/repo/compare/route";
import { POST as postRefs } from "@/app/api/repo/refs/route";
import type { CompareResponse, RefsLookupResponse, RepoResponse } from "@/lib/ingest/api";
import { compareBatch, isBranchName, lookupHeads } from "@/lib/ingest/github/compare";
import { pullCandidates, reduceActivity } from "@/lib/ingest/github/discovery";
import { githubJson, smallRepoHandler } from "./fixtures/github";

const sha = (n: number) => n.toString(16).padStart(40, "a");
const id = { owner: "acme", repo: "widgets" };

interface Seen { url: URL; method: string; body?: string }
let seen: Seen[] = [];
let original: typeof fetch;
function mock(handler: (request: Seen) => Response | Promise<Response>) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const request = { url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined };
    seen.push(request);
    return handler(request);
  }) as typeof fetch;
}
beforeEach(() => {
  seen = [];
  original = globalThis.fetch;
});
afterEach(() => {
  globalThis.fetch = original;
  delete process.env.CHRONOS_ACTIVITY_LOADING;
});

const event = (ref: string, after: string, timestamp: string, activity_type = "push") => ({
  id: 1, ref, before: sha(0), after, timestamp, activity_type,
  actor: { login: "octocat", id: 7, avatar_url: "https://avatars.example/octocat" },
});

describe("reduceActivity", () => {
  test("keeps the newest event per branch and drops tags, the default branch and deletions", () => {
    const { candidates, deleted } = reduceActivity([
      event("refs/heads/feature/a", sha(3), "2026-11-28T10:00:00Z"),
      event("refs/heads/main", sha(9), "2026-11-28T09:30:00Z"),
      event("refs/tags/v1", sha(8), "2026-11-28T09:00:00Z"),
      event("refs/heads/feature/a", sha(2), "2026-11-28T08:00:00Z"),
      event("refs/heads/gone", "0".repeat(40), "2026-11-28T07:00:00Z", "branch_deletion"),
      event("refs/heads/gone", sha(5), "2026-11-28T06:00:00Z"),
      event("refs/heads/bad", "not-a-sha", "2026-11-28T05:00:00Z"),
    ], "main");
    expect(candidates).toEqual([{ name: "feature/a", sha: sha(3), at: "2026-11-28T10:00:00Z", source: "activity" }]);
    expect(deleted).toEqual(["gone"]);
  });

  test("open pull requests add only same-repo heads not already known", () => {
    const known = new Set(["seen"]);
    const pulls = [
      { updated_at: "2026-11-28T10:00:00Z", head: { ref: "fork-work", sha: sha(1), repo: { full_name: "someone/widgets" } } },
      { updated_at: "2026-11-28T09:00:00Z", head: { ref: "seen", sha: sha(2), repo: { full_name: "acme/widgets" } } },
      { updated_at: "2026-11-28T08:00:00Z", head: { ref: "mine", sha: sha(3), repo: { full_name: "Acme/Widgets" } } },
      { updated_at: "2026-11-28T07:00:00Z", head: { ref: "deleted-fork", sha: sha(4), repo: null } },
    ];
    expect(pullCandidates(pulls, id, known, "main").map((c) => c.name)).toEqual(["mine"]);
  });
});

describe("GET /api/repo with activity loading", () => {
  const repoRequest = () => new Request("http://localhost/api/repo?repo=acme/widgets");

  test("is unchanged when the flag is off", async () => {
    mock(({ url }) => smallRepoHandler(url));
    const body = (await (await getRepo(repoRequest())).json()) as RepoResponse;
    expect(body.discovery).toBeUndefined();
    expect(seen.some(({ url }) => url.pathname.endsWith("/activity") || url.pathname.endsWith("/pulls"))).toBe(false);
  });

  test("returns ranked candidates without actor data, and reports its GitHub spend", async () => {
    process.env.CHRONOS_ACTIVITY_LOADING = "1";
    mock(({ url }) => {
      if (url.pathname.endsWith("/activity")) {
        expect(url.searchParams.get("per_page")).toBe("100");
        return githubJson([
          event("refs/heads/fresh", sha(7), "2026-11-28T10:00:00Z"),
          event("refs/heads/old", "0".repeat(40), "2026-11-28T09:00:00Z", "branch_deletion"),
        ]);
      }
      if (url.pathname.endsWith("/pulls")) {
        expect(url.searchParams.get("sort")).toBe("updated");
        return githubJson([{ updated_at: "2026-11-27T10:00:00Z", title: "Secret plan", body: "details", user: { login: "x" },
          head: { ref: "pr-branch", sha: sha(6), repo: { full_name: "acme/widgets" } } }]);
      }
      return smallRepoHandler(url);
    });
    const response = await getRepo(repoRequest());
    const text = await response.clone().text();
    const body = (await response.json()) as RepoResponse;
    expect(body.discovery).toEqual({
      candidates: [
        { name: "fresh", sha: sha(7), at: "2026-11-28T10:00:00Z", source: "activity" },
        { name: "pr-branch", sha: sha(6), at: "2026-11-27T10:00:00Z", source: "pull" },
      ],
      deleted: ["old"],
      activity: "ok",
      pulls: "ok",
      batch: false,
    });
    for (const leaked of ["octocat", "avatars.example", "Secret plan", "details"]) expect(text).not.toContain(leaked);
    expect(response.headers.get("x-github-calls")).toBe(String(seen.length));
  });

  test("a forbidden activity feed disables only that source", async () => {
    process.env.CHRONOS_ACTIVITY_LOADING = "1";
    mock(({ url }) => {
      if (url.pathname.endsWith("/activity")) return githubJson({ message: "Resource not accessible" }, { status: 403 });
      if (url.pathname.endsWith("/pulls")) return githubJson({ message: "Resource not accessible" }, { status: 403 });
      return smallRepoHandler(url);
    });
    const response = await getRepo(repoRequest());
    expect(response.status).toBe(200);
    const body = (await response.json()) as RepoResponse;
    expect(body.discovery).toMatchObject({ candidates: [], activity: "unavailable", pulls: "unavailable" });
    expect(body.history.commits.length).toBeGreaterThan(0);
  });
});

describe("POST /api/repo/compare", () => {
  const compareRequest = (body: unknown, type = "application/json") =>
    new Request("http://localhost/api/repo/compare", { method: "POST", headers: { "content-type": type }, body: JSON.stringify(body) });

  test("anonymous counts use the diff-free second page", async () => {
    mock(({ url }) => {
      if (url.pathname === "/repos/acme/widgets/compare/" + `${sha(1)}...${sha(2)}`) {
        expect(url.searchParams.get("page")).toBe("2");
        expect(url.searchParams.get("per_page")).toBe("1");
        return githubJson({ ahead_by: 2, behind_by: 5, merge_base_commit: { sha: sha(9) }, commits: [] });
      }
      return githubJson({ message: "Not Found" }, { status: 404 });
    });
    const response = await postCompare(compareRequest({ repo: "acme/widgets", base: { sha: sha(1) }, heads: [{ sha: sha(2) }, { sha: sha(3) }] }));
    const body = (await response.json()) as CompareResponse;
    expect(body.results).toEqual([
      { head: sha(2), base: sha(1), ahead: 2, behind: 5, mergeBase: sha(9) },
      { head: sha(3), unavailable: true },
    ]);
    expect(response.headers.get("x-github-calls")).toBe("2");
  });

  test("rejects non-JSON, malformed SHAs and oversized batches before calling GitHub", async () => {
    mock(() => githubJson({}));
    const ok = { repo: "acme/widgets", base: { sha: sha(1) }, heads: [{ sha: sha(2) }] };
    expect((await postCompare(compareRequest(ok, "text/plain"))).status).toBe(400);
    expect((await postCompare(compareRequest({ ...ok, heads: [{ sha: "main" }] }))).status).toBe(400);
    expect((await postCompare(compareRequest({ ...ok, heads: Array.from({ length: 26 }, (_, i) => ({ sha: sha(i) })) }))).status).toBe(400);
    expect(seen).toHaveLength(0);
  });

  test("a name git wouldn't accept only drops that head to a by-SHA count", async () => {
    mock(({ url }) => {
      expect(url.pathname).toContain(`${sha(1)}...${sha(2)}`);
      return githubJson({ ahead_by: 1, behind_by: 0, commits: [] });
    });
    const response = await postCompare(compareRequest({ repo: "acme/widgets", base: { sha: sha(1), name: "main" }, heads: [{ sha: sha(2), name: "../etc" }] }));
    expect(response.status).toBe(200);
    expect(((await response.json()) as CompareResponse).results).toEqual([{ head: sha(2), base: sha(1), ahead: 1, behind: 0 }]);
  });
});

describe("branch names follow git's ref-format rules", () => {
  test("accepts real names with # , and non-ASCII; rejects what git rejects", () => {
    for (const name of ["fix/#141405", "anthonykim1/testupstrea,por", "effect/split#2", "feature/ü", "release-1.37", "a/b.c"]) {
      expect(isBranchName(name)).toBe(true);
    }
    for (const name of ["a b", "a..b", "/a", "a/", "a.lock", "a/.b", "a~1", "a^", "a:b", "a?", "a*", "a[", "a\\b", "@", "a@{1}", "a//b", "x.", ""]) {
      expect(isBranchName(name)).toBe(false);
    }
  });
});

describe("batched GraphQL comparison", () => {
  const commit = (n: number, parents: number[] = []) => ({
    oid: sha(n), authoredDate: "2026-11-28T10:00:00Z", messageHeadline: `c${n}`, author: { name: "Ada" },
    parents: { nodes: parents.map((p) => ({ oid: sha(p) })) },
  });

  test("passes names as variables, drops raced pairs and reports moved tips", async () => {
    mock(({ body }) => {
      const { query, variables } = JSON.parse(body!) as { query: string; variables: Record<string, string> };
      expect(query).not.toContain("feature/x");
      expect(variables).toMatchObject({ base: "refs/heads/main", h0: "refs/heads/feature/x", h1: "refs/heads/feature/y" });
      return githubJson({ data: { repository: { ref: {
        c0: { aheadBy: 2, behindBy: 1, baseTarget: { oid: sha(1) }, headTarget: commit(5, [4]),
          commits: { nodes: [commit(4, [1]), commit(5, [4])] } },
        c1: { aheadBy: 1, behindBy: 0, baseTarget: { oid: sha(99) }, headTarget: commit(6, [1]), commits: { nodes: [] } },
      } } } });
    });
    const results = await compareBatch(id, { sha: sha(1), name: "main" },
      [{ sha: sha(4), name: "feature/x" }, { sha: sha(6), name: "feature/y" }], true, { accessToken: "token" });
    expect(results[0]).toMatchObject({ head: sha(4), currentHead: sha(5), ahead: 2, behind: 1 });
    expect((results[0] as { commits: { sha: string }[] }).commits.map((c) => c.sha)).toEqual([sha(5), sha(4)]);
    expect(results[1]).toEqual({ head: sha(6), unavailable: true });
  });
});

describe("branch lookups for refresh", () => {
  test("anonymous lookups are qualified, encoded, and separate deleted from unknown", async () => {
    mock(({ url }) => {
      if (url.pathname.endsWith("/git/ref/heads/feature/live")) return githubJson({ ref: "refs/heads/feature/live", object: { sha: sha(3) } });
      if (url.pathname.endsWith("/git/ref/heads/gone")) return githubJson({ message: "Not Found" }, { status: 404 });
      return githubJson({ message: "Server Error" }, { status: 500 });
    });
    const refs = await lookupHeads(id, ["feature/live", "gone", "flaky"]);
    expect(refs).toEqual([{ name: "feature/live", sha: sha(3) }, { name: "gone", sha: null }]);
  });

  test("the refs route leaves names git wouldn't accept unanswered", async () => {
    mock(() => githubJson({}));
    const request = new Request("http://localhost/api/repo/refs", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repo: "acme/widgets", names: ["a b"] }),
    });
    const unchecked = await postRefs(request);
    expect(unchecked.status).toBe(200);
    expect(((await unchecked.json()) as RefsLookupResponse).refs).toEqual([]);
    const valid = new Request("http://localhost/api/repo/refs", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repo: "acme/widgets", names: ["dev"] }),
    });
    mock(() => githubJson({ ref: "refs/heads/dev", object: { sha: sha(1) } }));
    expect(((await (await postRefs(valid)).json()) as RefsLookupResponse).refs).toEqual([{ name: "dev", sha: sha(1) }]);
  });
});
