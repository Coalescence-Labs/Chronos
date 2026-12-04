import { pruneUnreachable } from "@/lib/graph/reachability";
import type { CommitNode, Ref, RepoHistory } from "@/lib/graph/types";
import type {
  CompareRequest, CompareResponse, CommitsPageResponse, IngestErrorBody, RefsLookupRequest, RefsLookupResponse,
  RepoDiscovery, RepoResponse,
} from "./api";
import { ExactCounts } from "./counts";
import { IngestError, INGEST_ERROR_STATUS } from "./errors";

/**
 * Browser-side ingestion adapter: talks to the BFF routes and assembles the
 * normalized model progressively — first page renders fast, the rest
 * backfills page by page (decision #3's progressive-loading posture).
 */

export interface IngestResult {
  history: RepoHistory;
  /** GitHub default branch name from the BFF (for Glance / layout consumers). */
  defaultBranch: string;
  /** True when GitHub reports a private repository (Agent beta blocked). */
  private?: boolean;
  /** True while older history exists upstream that isn't loaded yet. */
  truncated: boolean;
  referencesTruncated?: boolean;
  /** Signed in, but the GitHub connection needs a reconnect (shared budget in use). */
  githubReconnectRequired?: boolean;
  /**
   * Lazy paging: fetches one more trunk page (100 commits) into the same
   * history and resolves with the updated result. Absent once everything is
   * loaded or the maxPages cap is reached — so the GitHub budget is only
   * spent on history the user actually scrolls toward.
   */
  loadMore?: () => Promise<IngestResult>;
  /**
   * Set when the backfill stopped early (rate limit, upstream hiccup) after
   * the first page already landed. The loaded history is kept, never torn
   * down; `resume` continues from the page or branch tip that failed.
   */
  interrupted?: IngestInterruption;
  /** Continue an interrupted backfill (remaining eager pages + branch tips). */
  resume?: () => Promise<IngestResult>;
  /**
   * Set when the server ran activity-first discovery (COA-813): branches
   * were chosen by recent activity, and exact counts are available on demand.
   */
  counts?: ExactCounts;
  activityDiscovery?: boolean;
}

export interface IngestInterruption {
  code: IngestError["code"];
  message: string;
  retryAfterSeconds?: number;
}

export interface IngestOptions {
  /** Hard cap on default-branch commit pages (100 commits each). */
  maxPages?: number;
  /** Pages loaded eagerly before returning; the rest go through loadMore. */
  initialPages?: number;
  /**
   * Cap on side branches loaded beyond the default branch (one page each),
   * so every branch ref can appear in the graph, not just the trunk.
   */
  maxBranchTips?: number;
  /** Called after each page so the UI can render incrementally. */
  onProgress?: (
    history: RepoHistory,
    meta: {
      defaultBranch: string; private?: boolean; referencesTruncated?: boolean; githubReconnectRequired?: boolean;
      counts?: ExactCounts; activityDiscovery?: boolean;
    },
  ) => void;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export const DEFAULT_MAX_PAGES = 10;
export const DEFAULT_INITIAL_PAGES = 3;
/** Side tips fetched so the active-branch rail (≤25) can jump/trace every open tip. */
export const DEFAULT_MAX_BRANCH_TIPS = 25;

/** Activity-first loading (COA-813): GitHub requests one anonymous load may spend in total. */
export const ANONYMOUS_LOAD_BUDGET = 30;
/** Commits fetched per branch tip: enough to reach the trunk for most active branches. */
export const TIP_PAGE_SIZE = 30;
/** Branches loaded in parallel (each costs one GitHub request; GitHub concurrency stays ≤ 6). */
const TIP_CONCURRENCY = 6;
const GITHUB_CALLS_HEADER = "x-github-calls";

/**
 * Loading order for activity-first discovery: an unmerged `develop` first
 * (owner decision), then recent activity, then open-PR heads, then the
 * alphabetical branch page as filler. The branch page's SHA wins when it has
 * the name, since it was read at the same moment and names a live branch.
 * Deleted branches and the default branch are skipped.
 */
export function rankCandidates(refs: readonly Ref[], discovery: RepoDiscovery, defaultBranch: string): { name: string; sha: string }[] {
  const live = new Map<string, string>();
  for (const ref of refs) if (ref.type === "branch" && !live.has(ref.name)) live.set(ref.name, ref.sha);
  const deleted = new Set(discovery.deleted.filter((name) => !live.has(name)));
  const seen = new Set([defaultBranch]);
  const out: { name: string; sha: string }[] = [];
  const push = (name: string, sha: string) => {
    if (seen.has(name) || deleted.has(name)) return;
    seen.add(name);
    out.push({ name, sha: live.get(name) ?? sha });
  };
  const develop = live.get("develop") ?? discovery.candidates.find((c) => c.name === "develop")?.sha;
  if (develop) push("develop", develop);
  for (const candidate of discovery.candidates) push(candidate.name, candidate.sha);
  for (const [name, sha] of live) push(name, sha);
  return out;
}

async function getJson<T>(
  fetchImpl: typeof fetch,
  url: string,
  signal?: AbortSignal,
  onCalls?: (calls: number) => void,
  payload?: unknown,
): Promise<T> {
  const deadline = AbortSignal.timeout(25_000);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  for (let attempt = 0; ; attempt++) {
    combined.throwIfAborted();
    const response = await fetchImpl(url, payload === undefined
      ? { signal: combined, cache: "no-store" }
      : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), signal: combined, cache: "no-store" });
    const calls = Number(response.headers?.get(GITHUB_CALLS_HEADER));
    if (onCalls && Number.isFinite(calls) && calls > 0) onCalls(calls);
    if (response.ok) return response.json() as Promise<T>;
    const body = (await response.json().catch(() => null)) as IngestErrorBody | null;
    if (body?.error?.code === "auth-refreshing" && attempt < 4) {
      combined.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const abort = () => { clearTimeout(timer); reject(combined.reason); };
        const timer = setTimeout(() => { combined.removeEventListener("abort", abort); resolve(); }, 1000 * 2 ** attempt);
        combined.addEventListener("abort", abort, { once: true });
      });
      continue;
    }
    if (body?.error && Object.hasOwn(INGEST_ERROR_STATUS, body.error.code) && typeof body.error.message === "string") {
      const { code, message, retryAfterSeconds } = body.error;
      throw new IngestError(code === "auth-refreshing" ? "reconnect-required" : code, message,
        Number.isFinite(retryAfterSeconds) && retryAfterSeconds! > 0 ? retryAfterSeconds : undefined);
    }
    throw new IngestError("upstream", "Something went wrong fetching the repository.");
  }
}

export async function fetchPublicRepoHistory(
  input: string,
  options: IngestOptions = {},
): Promise<IngestResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  // GitHub requests spent by this load, as reported by our routes (COA-813 budget).
  let spent = 0;
  const onCalls = (calls: number) => { spent += calls; };
  const requestJson = <T>(url: string, body?: unknown) => getJson<T>(fetchImpl, url, options.signal, onCalls, body);
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
  const repoParam = encodeURIComponent(input);

  const initial = await requestJson<RepoResponse>(`/api/repo?repo=${repoParam}`);
  const defaultBranch = initial.repo.defaultBranch;
  const repoPrivate = initial.repo.private === true;
  const history: RepoHistory = {
    commits: [...initial.history.commits],
    refs: initial.history.refs,
  };
  const discovery = initial.discovery;
  const counts = discovery ? new ExactCounts(input, discovery.batch) : undefined;
  // "Recently active" holds only when a signal answered; otherwise it's the alphabetical page.
  const activityDiscovery = discovery ? discovery.activity === "ok" || discovery.pulls === "ok" : undefined;
  const meta = {
    defaultBranch,
    ...(counts ? { counts, activityDiscovery } : {}),
    ...(repoPrivate ? { private: true as const } : { private: false as const }),
    ...(initial.referencesTruncated ? { referencesTruncated: true } : {}),
    ...(initial.githubReconnectRequired ? { githubReconnectRequired: true } : {}),
  };
  options.onProgress?.(history, meta);

  const merge = (commits: RepoHistory["commits"]): number => {
    // The dedupe set is rebuilt per call: a refresh (COA-127) may prune or
    // add commits in this shared history object between pages, so a
    // long-lived map would go stale and corrupt later merges.
    const known = new Set(history.commits.map((commit) => commit.sha));
    let added = 0;
    for (const commit of commits) {
      if (!known.has(commit.sha)) {
        known.add(commit.sha);
        history.commits.push(commit);
        added++;
      }
    }
    return added;
  };

  let nextPage = initial.nextPage;
  const branch = encodeURIComponent(defaultBranch);

  const fetchTrunkPage = async (page: number): Promise<number | null> => {
    const data = await requestJson<CommitsPageResponse>(
      `/api/repo/commits?repo=${repoParam}&sha=${branch}&page=${page}`,
    );
    merge(data.commits);
    options.onProgress?.(history, meta);
    return data.nextPage;
  };

  // Activity-first spends its budget on branch tips, so it loads one eager trunk page fewer.
  const initialPages = Math.min(options.initialPages ?? (discovery ? 2 : DEFAULT_INITIAL_PAGES), maxPages);
  const budgetLeft = () => (discovery && !discovery.batch ? ANONYMOUS_LOAD_BUDGET - spent : Infinity);
  const maxBranchTips = options.maxBranchTips ?? DEFAULT_MAX_BRANCH_TIPS;
  // Tips already asked for (loaded or attempted-and-landed) — a resume only
  // spends budget on the ones still missing.
  const fetchedTips = new Set<string>();
  let interrupted: IngestInterruption | undefined;

  // Side branches: the trunk pages only cover default-branch history, so
  // branch tips that haven't merged yet would never load — and a ref without
  // its commit can't appear in the graph. Load one page per missing tip;
  // deeper parents render as open edges until merged history picks them up.
  const pendingTips = () => {
    const loadedShas = new Set(history.commits.map((commit) => commit.sha));
    return history.refs
      .filter((ref) => ref.type === "branch" && !loadedShas.has(ref.sha) && !fetchedTips.has(ref.name))
      .slice(0, Math.max(0, maxBranchTips - fetchedTips.size));
  };

  /**
   * Eager trunk pages, then one page per missing tip. Once the first page has
   * painted, a failure here must not discard what already loaded (a rate
   * limit mid-backfill used to replace ~15 drawn branches with an error
   * screen, wasting the budget it had spent). Stop, keep the history, and
   * record why so the UI can say so and offer to resume. Aborts still throw.
   */
  async function backfill(): Promise<void> {
    interrupted = undefined;
    try {
      while (nextPage !== null && nextPage <= initialPages && budgetLeft() > 1) {
        nextPage = await fetchTrunkPage(nextPage);
      }
      if (discovery) {
        await loadActiveTips(discovery);
        return;
      }
      for (const ref of pendingTips()) {
        const page = await requestJson<CommitsPageResponse>(
          `/api/repo/commits?repo=${repoParam}&sha=${encodeURIComponent(ref.name)}&page=1`,
        );
        fetchedTips.add(ref.name);
        if (merge(page.commits) > 0) options.onProgress?.(history, meta);
      }
    } catch (error) {
      // Only the caller's own abort (navigation, unmount) ends the load. A
      // per-request timeout or network failure is just another interruption.
      if (options.signal?.aborted) throw error;
      const cause = error instanceof IngestError
        ? error
        : new IngestError("upstream", "GitHub took too long or couldn't be reached.");
      interrupted = {
        code: cause.code,
        message: cause.message,
        ...(cause.retryAfterSeconds !== undefined ? { retryAfterSeconds: cause.retryAfterSeconds } : {}),
      };
    }
  }

  /**
   * Activity-first tips (COA-813): ranked candidates, loaded in parallel.
   * With a server token one batched comparison per 25 branches draws them
   * and seeds exact counts; anonymously each tip is one small commits page,
   * inside ANONYMOUS_LOAD_BUDGET. Failures fall through to the outer
   * interruption handling with everything loaded so far kept.
   */
  async function loadActiveTips(found: RepoDiscovery): Promise<void> {
    if (!history.refs.some((ref) => ref.type === "branch" && ref.name === "develop")
      && !found.candidates.some((c) => c.name === "develop") && defaultBranch !== "develop"
      && initial.referencesTruncated && budgetLeft() > 1) {
      const lookup: RefsLookupRequest = { repo: input, names: ["develop"] };
      const { refs } = await requestJson<RefsLookupResponse>("/api/repo/refs", lookup);
      const develop = refs.find((ref) => ref.name === "develop" && ref.sha);
      if (develop?.sha) history.refs = [...history.refs, { name: "develop", type: "branch", sha: develop.sha }];
    }
    const ranked = rankCandidates(history.refs, found, defaultBranch);
    const byName = new Map(history.refs.map((ref, index) => [`${ref.type}:${ref.name}`, index]));
    const refs = [...history.refs];
    for (const candidate of ranked) {
      const index = byName.get(`branch:${candidate.name}`);
      if (index === undefined) refs.push({ name: candidate.name, type: "branch", sha: candidate.sha });
    }
    history.refs = refs;
    options.onProgress?.(history, meta);

    const loaded = new Set(history.commits.map((commit) => commit.sha));
    let queue = ranked.filter((candidate) => !fetchedTips.has(candidate.name) && !loaded.has(candidate.sha));
    let drawn = ranked.filter((candidate) => fetchedTips.has(candidate.name)).length;
    const trunkTip = history.refs.find((ref) => ref.type === "branch" && ref.name === defaultBranch)?.sha
      ?? history.refs.find((ref) => ref.type === "head")?.sha;

    if (found.batch && trunkTip && counts) {
      const retry: typeof queue = [];
      while (queue.length && drawn < maxBranchTips) {
        const chunk = queue.splice(0, Math.min(25, maxBranchTips - drawn));
        const request: CompareRequest = {
          repo: input, base: { sha: trunkTip, name: defaultBranch }, heads: chunk, withCommits: true,
        };
        const { results } = await requestJson<CompareResponse>("/api/repo/compare", request);
        counts.record(trunkTip, results);
        results.forEach((result, index) => {
          const candidate = chunk[index]!;
          if ("unavailable" in result || !result.commits) { retry.push(candidate); return; }
          fetchedTips.add(candidate.name);
          drawn++;
          if (result.currentHead) {
            history.refs = history.refs.map((ref) => ref.type === "branch" && ref.name === candidate.name ? { ...ref, sha: result.currentHead! } : ref);
          }
          if (result.ahead > 0) merge(result.commits);
        });
        options.onProgress?.(history, meta);
      }
      queue = retry;
    }

    while (queue.length && drawn < maxBranchTips) {
      const have = new Set(history.commits.map((commit) => commit.sha));
      queue = queue.filter((candidate) => !have.has(candidate.sha));
      const room = Math.min(TIP_CONCURRENCY, maxBranchTips - drawn, budgetLeft());
      if (room <= 0 || !queue.length) break;
      const chunk = queue.splice(0, room);
      const settled = await Promise.allSettled(chunk.map((candidate) => requestJson<CommitsPageResponse>(
        `/api/repo/commits?repo=${repoParam}&sha=${candidate.sha}&page=1&per_page=${TIP_PAGE_SIZE}`,
      )));
      let failure: unknown;
      settled.forEach((outcome, index) => {
        if (outcome.status === "rejected") { failure ??= outcome.reason; return; }
        fetchedTips.add(chunk[index]!.name);
        drawn++;
        merge(outcome.value.commits);
      });
      options.onProgress?.(history, meta);
      if (failure) {
        // Unfetched candidates go back to the front so a resume continues in rank order.
        queue = [...chunk.filter((candidate) => !fetchedTips.has(candidate.name)), ...queue];
        throw failure;
      }
    }
  }

  async function resume(): Promise<IngestResult> {
    await backfill();
    return makeResult();
  }

  await backfill();

  async function loadMore(): Promise<IngestResult> {
    // Pages are numbered from the *current* tip: a refresh that advanced the
    // branch shifts older history to higher page numbers, so a page can come
    // back fully deduplicated. Skip ahead until new commits land (or the
    // cap/end), so every call makes visible progress.
    while (nextPage !== null && nextPage <= maxPages) {
      const before = history.commits.length;
      nextPage = await fetchTrunkPage(nextPage);
      if (history.commits.length > before) break;
    }
    return makeResult();
  }

  function makeResult(): IngestResult {
    return {
      history,
      defaultBranch,
      private: repoPrivate,
      truncated: nextPage !== null,
      ...(initial.referencesTruncated ? { referencesTruncated: true } : {}),
      ...(initial.githubReconnectRequired ? { githubReconnectRequired: true } : {}),
      loadMore: nextPage !== null && nextPage <= maxPages ? loadMore : undefined,
      ...(interrupted ? { interrupted, resume } : {}),
      ...(counts ? { counts, activityDiscovery } : {}),
    };
  }

  return makeResult();
}

export interface RefreshResult {
  history: RepoHistory;
  /** True if any ref moved, appeared, or disappeared since `existing`. */
  changed: boolean;
  /** New commits that survived reconciliation. */
  added: number;
  /** Loaded commits dropped because no current ref reaches them. */
  pruned: number;
}

export interface RefreshOptions {
  /** Cap on trunk pages fetched to reconnect an advanced default branch. */
  maxPages?: number;
  /** Cap on moved-tip pages fetched to reconcile advanced branches. */
  maxBranchTips?: number;
  /** Called once the reconciled history is ready, for in-place re-render. */
  onProgress?: (history: RepoHistory) => void;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

/**
 * Re-sync a loaded history with upstream (COA-100, reconciled per COA-127).
 * The result is equivalent to a fresh load of the current upstream state —
 * additions *and* removals — while updating `existing` in place so the
 * viewport, selection, trace, and the lazy-paging continuation all survive.
 *
 * Mechanics:
 * 1. One `/api/repo` request. If no ref moved, nothing upstream changed —
 *    return immediately (the COA-100 single-request happy-path guarantee).
 * 2. Gap-fill: keep fetching trunk pages while the newly fetched history
 *    still has parents that are neither loaded nor fetched — i.e. until the
 *    new commits connect to the loaded graph (a large advance can outrun
 *    page 1). Capped by maxPages; if the gap can't be closed, reconciliation
 *    degrades to fresh-load semantics (disconnected old rows are pruned).
 * 3. Back-fill branch tips that still lack a loaded commit, one page each,
 *    exactly like the initial ingest (capped by maxBranchTips).
 * 4. Reconcile: swap in the fresh refs, prune commits no current ref
 *    reaches (deleted branches, rebases, force-pushes, squash-merges), and
 *    restore newest-first order.
 * 5. Apply atomically to `existing` — a mid-flight error leaves the loaded
 *    graph untouched (no data loss).
 */
export async function refreshRepoHistory(
  input: string,
  existing: RepoHistory,
  options: RefreshOptions = {},
): Promise<RefreshResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  let spent = 0;
  const onCalls = (calls: number) => { spent += calls; };
  const requestJson = <T>(url: string, body?: unknown) => getJson<T>(fetchImpl, url, options.signal, onCalls, body);
  const repoParam = encodeURIComponent(input);

  const initial = await requestJson<RepoResponse>(`/api/repo?repo=${repoParam}`);
  const discovery = initial.discovery;
  const freshRefs = discovery
    ? await reconcileActivityRefs(input, existing, initial, discovery, requestJson)
    : initial.history.refs;
  const budgetLeft = () => (discovery && !discovery.batch ? ANONYMOUS_LOAD_BUDGET - spent : Infinity);

  // Happy path: identical refs mean the upstream reachable state is
  // identical too — page 1 from an unmoved tip holds nothing new. One
  // request, no churn, the loaded object untouched.
  if (!refsChanged(existing.refs, freshRefs)) {
    return { history: existing, changed: false, added: 0, pruned: 0 };
  }

  const known = new Set(existing.commits.map((commit) => commit.sha));
  const fetched: CommitNode[] = [];
  const fetchedShas = new Set<string>();
  const record = (commits: readonly CommitNode[]) => {
    for (const commit of commits) {
      if (!known.has(commit.sha) && !fetchedShas.has(commit.sha)) {
        fetchedShas.add(commit.sha);
        fetched.push(commit);
      }
    }
  };

  record(initial.history.commits);

  // The newly fetched history is connected once every parent it references
  // is either already loaded or itself fetched. Until then, still-reachable
  // loaded rows below the gap would be indistinguishable from orphans and
  // pruning would eat them — so keep paging the trunk toward the gap.
  const dangling = () =>
    fetched.some((commit) =>
      commit.parents.some((parent) => !known.has(parent) && !fetchedShas.has(parent)),
    );

  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
  const branch = encodeURIComponent(initial.repo.defaultBranch);
  let nextPage = initial.nextPage;
  while (nextPage !== null && nextPage <= maxPages && dangling() && budgetLeft() > 0) {
    const page = await requestJson<CommitsPageResponse>(
      `/api/repo/commits?repo=${repoParam}&sha=${branch}&page=${nextPage}`,
    );
    record(page.commits);
    nextPage = page.nextPage;
  }

  // A tip that moved beyond the fetched pages is a ref with no loaded
  // commit — fetch one page each so it anchors to a real node, mirroring
  // the initial ingest posture (deeper parents render as open edges).
  const maxTips = options.maxBranchTips ?? DEFAULT_MAX_BRANCH_TIPS;
  const unloaded = freshRefs.filter(
    (ref) => ref.type === "branch" && !known.has(ref.sha) && !fetchedShas.has(ref.sha),
  );
  const missingTips = (discovery ? refreshTipOrder(existing, unloaded, initial, discovery, maxTips) : unloaded)
    .slice(0, maxTips);
  for (const ref of missingTips) {
    if (budgetLeft() <= 0) break;
    // Activity-first fetches by SHA with a small page; the classic path keeps its by-name page.
    const target = discovery ? `${ref.sha}&per_page=${TIP_PAGE_SIZE}` : encodeURIComponent(ref.name);
    const page = await requestJson<CommitsPageResponse>(`/api/repo/commits?repo=${repoParam}&sha=${target}&page=1`);
    record(page.commits);
  }

  // Activity-first: a drawn branch whose new tip didn't fit the budget keeps
  // its last drawn tip until the next refresh, rather than vanishing.
  let reconciledRefs = freshRefs;
  if (discovery) {
    const drawn = new Map(existing.refs.filter((ref) => ref.type === "branch" && known.has(ref.sha)).map((ref) => [ref.name, ref.sha]));
    reconciledRefs = freshRefs.map((ref) => ref.type === "branch" && !known.has(ref.sha) && !fetchedShas.has(ref.sha) && drawn.has(ref.name)
      ? { ...ref, sha: drawn.get(ref.name)! } : ref);
  }

  // Reconcile: fresh refs decide reachability; whatever they can't reach is
  // gone upstream (or never existed there) and goes here too.
  const { history: reconciled, pruned } = pruneUnreachable({
    commits: [...existing.commits, ...fetched],
    refs: reconciledRefs,
  });

  // Restore the model contract's newest-first order (stable, so equal
  // timestamps keep their relative page order); layout tie-breaks by it.
  const time = (commit: CommitNode): number => {
    const parsed = Date.parse(commit.date);
    return Number.isNaN(parsed) ? 0 : parsed;
  };
  const commits = [...reconciled.commits].sort((a, b) => time(b) - time(a));

  const survivors = new Set(commits.map((commit) => commit.sha));
  const added = fetched.filter((commit) => survivors.has(commit.sha)).length;

  // Apply atomically to the live object: the lazy-paging continuation from
  // fetchPublicRepoHistory closes over it, so mutating in place keeps the
  // cursor and the rendered history coherent.
  existing.commits.length = 0;
  existing.commits.push(...commits);
  existing.refs = reconciledRefs;

  options.onProgress?.(existing);
  return { history: existing, changed: true, added, pruned };
}

/**
 * Activity-first refresh order (COA-813): drawn branches that moved come
 * first, so a live branch never loses its line; then newly discovered
 * branches in rank order; the alphabetical page only fills while fewer than
 * `maxTips` branches are drawn.
 */
export function refreshTipOrder(existing: RepoHistory, unloaded: readonly Ref[], initial: RepoResponse, discovery: RepoDiscovery, maxTips: number): Ref[] {
  const defaultBranch = initial.repo.defaultBranch;
  const loaded = new Set(existing.commits.map((commit) => commit.sha));
  const drawnBefore = new Set(existing.refs
    .filter((ref) => ref.type === "branch" && ref.name !== defaultBranch && loaded.has(ref.sha)).map((ref) => ref.name));
  const rank = new Map(rankCandidates(initial.history.refs, discovery, defaultBranch).map((candidate, index) => [candidate.name, index]));
  const discovered = new Set([...discovery.candidates.map((candidate) => candidate.name), "develop"]);
  const moved = unloaded.filter((ref) => drawnBefore.has(ref.name));
  const fresh = unloaded.filter((ref) => !drawnBefore.has(ref.name) && discovered.has(ref.name))
    .sort((a, b) => (rank.get(a.name) ?? Infinity) - (rank.get(b.name) ?? Infinity));
  const room = Math.max(0, maxTips - drawnBefore.size - fresh.length);
  const filler = unloaded.filter((ref) => !drawnBefore.has(ref.name) && !discovered.has(ref.name)).slice(0, room);
  return [...moved, ...fresh, ...filler];
}

/** Branch lookups one refresh may spend: anonymous sessions share GitHub's 60/hr budget. */
const ANONYMOUS_REF_CHECKS = 10;

/**
 * Activity-first refresh refs (COA-813). The fresh response only sees
 * recent activity plus one alphabetical page, so a branch missing from it
 * isn't evidence of deletion. A previously loaded branch is dropped only
 * when GitHub confirms it: a deletion event, absence from a complete branch
 * list, or a qualified lookup that finds nothing. Otherwise it's kept, at
 * the SHA a lookup returns or, past the lookup budget, at its last known SHA.
 */
export async function reconcileActivityRefs(
  input: string,
  existing: RepoHistory,
  initial: RepoResponse,
  discovery: RepoDiscovery,
  requestJson: <T>(url: string, body?: unknown) => Promise<T>,
): Promise<Ref[]> {
  const defaultBranch = initial.repo.defaultBranch;
  const refs = [...initial.history.refs];
  const names = new Set(refs.filter((ref) => ref.type === "branch").map((ref) => ref.name));
  for (const candidate of rankCandidates(initial.history.refs, discovery, defaultBranch)) {
    if (!names.has(candidate.name)) {
      names.add(candidate.name);
      refs.push({ name: candidate.name, type: "branch", sha: candidate.sha });
    }
  }
  const deleted = new Set(discovery.deleted);
  const complete = !initial.referencesTruncated;
  const missing = existing.refs.filter((ref) =>
    ref.type === "branch" && ref.name !== defaultBranch && !names.has(ref.name) && !deleted.has(ref.name));
  if (!missing.length || complete) return refs;

  const loaded = new Map(existing.commits.map((commit) => [commit.sha, Date.parse(commit.date) || 0]));
  const ordered = [...missing].sort((a, b) =>
    Number(loaded.has(b.sha)) - Number(loaded.has(a.sha)) || (loaded.get(b.sha) ?? 0) - (loaded.get(a.sha) ?? 0));
  const checks = ordered.slice(0, discovery.batch ? 25 : ANONYMOUS_REF_CHECKS);
  let answers = new Map<string, string | null>();
  try {
    const lookup: RefsLookupRequest = { repo: input, names: checks.map((ref) => ref.name) };
    const { refs: found } = await requestJson<RefsLookupResponse>("/api/repo/refs", lookup);
    answers = new Map(found.map((ref) => [ref.name, ref.sha]));
  } catch {
    // Couldn't check: keep every previously loaded branch where it was.
  }
  for (const ref of missing) {
    const answer = answers.get(ref.name);
    if (answer === null) continue; // confirmed deleted
    refs.push({ name: ref.name, type: "branch", sha: answer ?? ref.sha });
  }
  return refs;
}

/** Refs differ if the set of (name → sha) bindings isn't identical. */
function refsChanged(before: RepoHistory["refs"], after: RepoHistory["refs"]): boolean {
  if (before.length !== after.length) return true;
  const prior = new Map(before.map((ref) => [ref.name, ref.sha]));
  return after.some((ref) => prior.get(ref.name) !== ref.sha);
}
