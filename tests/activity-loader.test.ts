import { describe, expect, test } from "bun:test";
import type { CommitsPageResponse, CompareRequest, RefsLookupRequest, RepoDiscovery, RepoResponse } from "@/lib/ingest/api";
import { ANONYMOUS_LOAD_BUDGET, fetchPublicRepoHistory, rankCandidates, refreshRepoHistory } from "@/lib/ingest/client";
import type { CommitNode, RepoHistory } from "@/lib/graph/types";

const sha = (label: string) => Bun.hash(label).toString(16).padStart(16, "0").repeat(3).slice(0, 40);
const node = (label: string, parents: string[] = [], date = "2026-11-28T10:00:00Z"): CommitNode =>
  ({ sha: sha(label), parents: parents.map(sha), author: "Ada", date, message: label });

function discovery(candidates: string[], extra: Partial<RepoDiscovery> = {}): RepoDiscovery {
  return {
    candidates: candidates.map((name, i) => ({ name, sha: sha(`tip-${name}`), at: `2026-11-28T${String(23 - (i % 24)).padStart(2, "0")}:00:00Z`, source: "activity" as const })),
    deleted: [], activity: "ok", pulls: "skipped", batch: false, ...extra,
  };
}

function initialResponse(found: RepoDiscovery, refs: RepoHistory["refs"] = [], truncated = true): RepoResponse {
  return {
    repo: { owner: "acme", repo: "big", defaultBranch: "main" },
    history: { commits: [node("t3", ["t2"]), node("t2", ["t1"])], refs: [{ name: "HEAD", type: "head", sha: sha("t3") }, { name: "main", type: "branch", sha: sha("t3") }, ...refs] },
    nextPage: 2,
    ...(truncated ? { referencesTruncated: true } : {}),
    discovery: found,
  };
}

interface Bff {
  fetchImpl: typeof fetch;
  calls: { path: string; body?: unknown }[];
  spent: () => number;
  peak: () => number;
}

/** A BFF stand-in that reports each route's GitHub spend like the real one. */
function bff(initial: RepoResponse, handlers: { refs?: (body: RefsLookupRequest) => unknown; compare?: (body: CompareRequest) => unknown; repoCost?: number } = {}): Bff {
  const calls: Bff["calls"] = [];
  let spent = 0;
  let inFlight = 0;
  let peak = 0;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input.toString(), "http://localhost");
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ path: url.pathname + url.search, body });
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 1));
    inFlight--;
    const reply = (json: unknown, github: number) => {
      spent += github;
      return Response.json(json, { headers: { "X-GitHub-Calls": String(github) } });
    };
    if (url.pathname === "/api/repo") return reply(initial, handlers.repoCost ?? 5);
    if (url.pathname === "/api/repo/refs") return reply(handlers.refs?.(body) ?? { refs: [] }, (body as RefsLookupRequest).names.length);
    if (url.pathname === "/api/repo/compare") return reply(handlers.compare?.(body) ?? { results: [] }, 1);
    const target = url.searchParams.get("sha")!;
    if (target === "main") return reply({ commits: [node("t1")], nextPage: null } satisfies CommitsPageResponse, 1);
    expect(url.searchParams.get("per_page")).toBe("30");
    return reply({ commits: [{ ...node("x"), sha: target, parents: [sha("t2")] }], nextPage: null } satisfies CommitsPageResponse, 1);
  }) as typeof fetch;
  return { fetchImpl, calls, spent: () => spent, peak: () => peak };
}

describe("rankCandidates", () => {
  test("develop first, then activity, then the branch page; deleted and default skipped", () => {
    const found = discovery(["fresh", "main", "gone"], { deleted: ["old"] });
    found.candidates.push({ name: "develop", sha: sha("dev-old"), at: "2026-01-01T00:00:00Z", source: "activity" });
    const refs = [
      { name: "aaa-alpha", type: "branch" as const, sha: sha("a") },
      { name: "develop", type: "branch" as const, sha: sha("dev-live") },
      { name: "old", type: "branch" as const, sha: sha("old") },
    ];
    found.deleted.push("gone");
    expect(rankCandidates(refs, found, "main")).toEqual([
      { name: "develop", sha: sha("dev-live") },
      { name: "fresh", sha: sha("tip-fresh") },
      { name: "aaa-alpha", sha: sha("a") },
      { name: "old", sha: sha("old") },
    ]);
  });
});

describe("activity-first load", () => {
  test("loads ranked tips in parallel within the anonymous budget", async () => {
    const names = Array.from({ length: 40 }, (_, i) => `feature/${i}`);
    const mock = bff(initialResponse(discovery(names)));
    const result = await fetchPublicRepoHistory("acme/big", { fetchImpl: mock.fetchImpl });
    expect(mock.spent()).toBeLessThanOrEqual(ANONYMOUS_LOAD_BUDGET);
    expect(mock.peak()).toBeLessThanOrEqual(6);
    const tipRequests = mock.calls.filter((c) => c.path.includes("per_page=30"));
    expect(tipRequests[0]!.path).toContain(sha("tip-feature/0"));
    // 5 for /api/repo, 1 eager trunk page and 1 develop lookup leave 23 for tips.
    expect(mock.calls.filter((c) => c.path === "/api/repo/refs")).toHaveLength(1);
    expect(tipRequests).toHaveLength(23);
    expect(result.activityDiscovery).toBe(true);
    expect(result.history.refs.some((ref) => ref.name === "feature/39")).toBe(true);
    expect(result.history.commits.some((c) => c.sha === sha("tip-feature/22"))).toBe(true);
    expect(result.history.commits.some((c) => c.sha === sha("tip-feature/23"))).toBe(false);
  });

  test("with a server token, one batched comparison draws tips and seeds counts", async () => {
    const found = discovery(["a", "b", "c"], { batch: true });
    const mock = bff(initialResponse(found), {
      compare: (body) => ({
        results: body.heads.map((head) => head.name === "b"
          ? { head: head.sha, unavailable: true }
          : { head: head.sha, base: body.base.sha, ahead: 1, behind: 2, ...(head.name === "c" ? { currentHead: sha("c-moved") } : {}),
            commits: [{ ...node(`n-${head.name}`), sha: head.name === "c" ? sha("c-moved") : head.sha, parents: [sha("t2")] }] }),
      }),
    });
    const result = await fetchPublicRepoHistory("acme/big", { fetchImpl: mock.fetchImpl });
    const compare = mock.calls.find((c) => c.path === "/api/repo/compare")!.body as CompareRequest;
    expect(compare).toMatchObject({ base: { sha: sha("t3"), name: "main" }, withCommits: true });
    expect(compare.heads.map((h) => h.name)).toEqual(["a", "b", "c"]);
    expect(result.counts!.get(sha("t3"), sha("tip-a"))).toEqual({ ahead: 1, behind: 2 });
    expect(result.history.refs.find((ref) => ref.name === "c")!.sha).toBe(sha("c-moved"));
    // The unanswered branch falls back to a commits page.
    expect(mock.calls.some((c) => c.path.includes(sha("tip-b")))).toBe(true);
  });

  test("looks up develop when no source mentions it and the branch list is partial", async () => {
    const mock = bff(initialResponse(discovery(["x"])), { refs: () => ({ refs: [{ name: "develop", sha: sha("dev") }] }) });
    const result = await fetchPublicRepoHistory("acme/big", { fetchImpl: mock.fetchImpl });
    const lookup = mock.calls.find((c) => c.path === "/api/repo/refs");
    expect((lookup!.body as RefsLookupRequest).names).toEqual(["develop"]);
    const tips = mock.calls.filter((c) => c.path.includes("per_page=30")).map((c) => c.path);
    expect(tips[0]).toContain(sha("dev"));
    expect(result.history.refs.some((ref) => ref.name === "develop")).toBe(true);
  });
});

describe("activity-first refresh", () => {
  const existing = (): RepoHistory => ({
    commits: [node("t3", ["t2"]), node("t2", ["t1"]), { ...node("q"), sha: sha("quiet"), parents: [sha("t2")] },
      { ...node("g"), sha: sha("gone-tip"), parents: [sha("t2")] }, { ...node("u"), sha: sha("unchecked"), parents: [sha("t2")] }],
    refs: [
      { name: "HEAD", type: "head", sha: sha("t3") }, { name: "main", type: "branch", sha: sha("t3") },
      { name: "quiet", type: "branch", sha: sha("quiet") }, { name: "gone", type: "branch", sha: sha("gone-tip") },
      { name: "unchecked", type: "branch", sha: sha("unchecked") }, { name: "deleted-event", type: "branch", sha: sha("t2") },
    ],
  });

  test("keeps branches that aged out of the activity window; drops only confirmed deletions", async () => {
    const found = discovery([], { deleted: ["deleted-event"] });
    const mock = bff(initialResponse(found), {
      refs: (body) => ({
        refs: body.names.flatMap((name): { name: string; sha: string | null }[] =>
          name === "quiet" ? [{ name, sha: sha("quiet") }] : name === "gone" ? [{ name, sha: null }] : []),
      }),
    });
    const before = existing();
    await refreshRepoHistory("acme/big", before, { fetchImpl: mock.fetchImpl });
    const names = before.refs.filter((ref) => ref.type === "branch").map((ref) => ref.name).sort();
    expect(names).toEqual(["main", "quiet", "unchecked"]);
    expect(before.commits.some((c) => c.sha === sha("quiet"))).toBe(true);
    expect(before.commits.some((c) => c.sha === sha("gone-tip"))).toBe(false);
  });

  test("a complete branch list is authoritative, so no lookups are spent", async () => {
    const mock = bff(initialResponse(discovery([]), [], false));
    const before = existing();
    await refreshRepoHistory("acme/big", before, { fetchImpl: mock.fetchImpl });
    expect(mock.calls.some((c) => c.path === "/api/repo/refs")).toBe(false);
    expect(before.refs.filter((ref) => ref.type === "branch").map((ref) => ref.name)).toEqual(["main"]);
  });
});

describe("exact count store", () => {
  test("anonymous sessions request at most 10 counts per base; answers and misses are distinct", async () => {
    const { ExactCounts, ANONYMOUS_COUNTS_PER_BASE } = await import("@/lib/ingest/counts");
    const store = new ExactCounts("acme/big", false);
    const seen: CompareRequest[] = [];
    const fetchImpl = (async (_: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(init!.body as string) as CompareRequest;
      seen.push(body);
      return Response.json({ results: body.heads.map((head, i) => i === 0
        ? { head: head.sha, unavailable: true }
        : { head: head.sha, base: body.base.sha, ahead: i, behind: 0 }) });
    }) as typeof fetch;
    const heads = Array.from({ length: 14 }, (_, i) => ({ sha: sha(`h${i}`) }));
    const versions: number[] = [];
    store.subscribe(() => versions.push(store.getVersion()));
    const pending = store.request({ sha: sha("base") }, heads, { fetchImpl });
    expect(store.get(sha("base"), sha("h0"))).toBe("pending");
    await pending;
    expect(seen[0]!.heads).toHaveLength(ANONYMOUS_COUNTS_PER_BASE);
    expect(store.get(sha("base"), sha("h0"))).toBe("unavailable");
    expect(store.get(sha("base"), sha("h3"))).toEqual({ ahead: 3, behind: 0 });
    expect(store.get(sha("base"), sha("h12"))).toBeUndefined();
    await store.request({ sha: sha("base") }, heads, { fetchImpl });
    expect(seen).toHaveLength(1);
    expect(versions.length).toBeGreaterThan(1);
  });
});

describe("activity-first refresh order", () => {
  const alphabetical = Array.from({ length: 30 }, (_, i) => ({ name: `aaa-${String(i).padStart(2, "0")}`, type: "branch" as const, sha: sha(`aaa-${i}`) }));
  const before = (): RepoHistory => ({
    commits: [node("t3", ["t2"]), node("t2", ["t1"]), { ...node("b1"), sha: sha("busy-1"), parents: [sha("t2")] }],
    refs: [{ name: "HEAD", type: "head", sha: sha("t3") }, { name: "main", type: "branch", sha: sha("t3") }, { name: "busy", type: "branch", sha: sha("busy-1") }],
  });
  const fresh = () => {
    const found = discovery(["new-one"]);
    return initialResponse(found, [...alphabetical, { name: "busy", type: "branch", sha: sha("busy-2") }]);
  };

  test("moved on-screen branches first, then new candidates, before any alphabetical filler", async () => {
    const mock = bff(fresh());
    const history = before();
    await refreshRepoHistory("acme/big", history, { fetchImpl: mock.fetchImpl });
    const tips = mock.calls.filter((c) => c.path.includes("per_page=30")).map((c) => new URL(c.path, "http://x").searchParams.get("sha"));
    expect(tips[0]).toBe(sha("busy-2"));
    expect(tips[1]).toBe(sha("tip-new-one"));
    expect(history.refs.find((ref) => ref.name === "busy")!.sha).toBe(sha("busy-2"));
    expect(history.commits.some((c) => c.sha === sha("busy-2"))).toBe(true);
  });

  test("a moved branch the budget can't reach keeps its last drawn tip", async () => {
    const mock = bff(fresh(), { repoCost: ANONYMOUS_LOAD_BUDGET });
    const history = before();
    await refreshRepoHistory("acme/big", history, { fetchImpl: mock.fetchImpl });
    expect(mock.calls.some((c) => c.path.includes("per_page=30"))).toBe(false);
    expect(history.refs.find((ref) => ref.name === "busy")!.sha).toBe(sha("busy-1"));
    expect(history.commits.some((c) => c.sha === sha("busy-1"))).toBe(true);
  });
});
