import type { CompareRequest, CompareResponse, CompareResult } from "./api";

/**
 * Exact ahead/behind counts for (base, head) SHA pairs (COA-813), held in
 * tab memory for one repo view. Keys are both SHAs, so a moved branch or
 * default branch can never reuse a stale count: it simply asks again.
 * Counts are never adjusted arithmetically.
 */

export type ExactCount = { ahead: number; behind: number };
export type CountState = ExactCount | "pending" | "unavailable";

/** Anonymous sessions share GitHub's 60/hr budget: at most this many compares per base. */
export const ANONYMOUS_COUNTS_PER_BASE = 10;
const BATCH = 25;

const key = (base: string, head: string) => `${base}:${head}`;

export interface CountsRequestOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export class ExactCounts {
  private states = new Map<string, CountState>();
  private spentPerBase = new Map<string, number>();
  private listeners = new Set<() => void>();
  private version = 0;

  /** `batch`: the server holds a token, so counts don't spend the shared anonymous budget. */
  constructor(readonly repo: string, readonly batch: boolean) {}

  get(base: string, head: string): CountState | undefined {
    return this.states.get(key(base, head));
  }

  /** Records results of a compare against `base` (the loader seeds counts this way). */
  record(base: string, results: readonly CompareResult[]) {
    for (const result of results) this.store(base, result);
    this.changed();
  }

  private store(base: string, result: CompareResult) {
    if ("unavailable" in result) this.states.set(key(base, result.head), "unavailable");
    // A batched answer may describe the branch's newer tip; key it by what was actually compared.
    else this.states.set(key(result.base, result.currentHead ?? result.head), { ahead: result.ahead, behind: result.behind });
  }

  /**
   * Fetches counts for heads that have none yet. Anonymous sessions stop at
   * ANONYMOUS_COUNTS_PER_BASE per base; the rest stay unrequested.
   */
  async request(base: { sha: string; name?: string }, heads: readonly { sha: string; name?: string }[], options: CountsRequestOptions = {}) {
    const fresh = heads.filter((head) => head.sha !== base.sha && !this.states.has(key(base.sha, head.sha)));
    const unique = [...new Map(fresh.map((head) => [head.sha, head])).values()];
    const spent = this.spentPerBase.get(base.sha) ?? 0;
    const wanted = this.batch ? unique : unique.slice(0, Math.max(0, ANONYMOUS_COUNTS_PER_BASE - spent));
    if (!wanted.length) return;
    if (!this.batch) this.spentPerBase.set(base.sha, spent + wanted.length);
    for (const head of wanted) this.states.set(key(base.sha, head.sha), "pending");
    this.changed();
    const fetchImpl = options.fetchImpl ?? fetch;
    for (let i = 0; i < wanted.length; i += BATCH) {
      const chunk = wanted.slice(i, i + BATCH);
      const body: CompareRequest = { repo: this.repo, base, heads: chunk };
      try {
        const response = await fetchImpl("/api/repo/compare", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: options.signal, cache: "no-store",
        });
        if (!response.ok) throw new Error(String(response.status));
        const { results } = (await response.json()) as CompareResponse;
        for (const result of results) this.store(base.sha, result);
        // A pair GitHub didn't answer stays retryable rather than pending forever.
        for (const head of chunk) if (this.states.get(key(base.sha, head.sha)) === "pending") this.states.set(key(base.sha, head.sha), "unavailable");
      } catch {
        if (options.signal?.aborted) {
          for (const head of chunk) if (this.states.get(key(base.sha, head.sha)) === "pending") this.states.delete(key(base.sha, head.sha));
        } else {
          for (const head of chunk) if (this.states.get(key(base.sha, head.sha)) === "pending") this.states.set(key(base.sha, head.sha), "unavailable");
        }
      }
      this.changed();
    }
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getVersion = () => this.version;

  private changed() {
    this.version++;
    for (const listener of this.listeners) listener();
  }
}
