import { mergedBranchName } from "./lines";
import type { CommitNode, RepoHistory } from "./types";

export type GraphSearchTarget =
  | { sha: string; kind: "commit" }
  | { sha: string; kind: "branch" | "tag"; name: string };

export interface GraphSearchResult {
  sha: string;
  kind: GraphSearchTarget["kind"];
  id: string;
  label: string;
  author?: string;
  loaded: boolean;
}

interface SearchRef extends GraphSearchResult {
  normalizedLabel: string;
}

interface GraphSearchIndex {
  refs: readonly SearchRef[];
  commits: readonly CommitNode[];
}

const RESULT_LIMIT = 30;
const RANKS = 7;

export function indexGraphSearch(history: RepoHistory): GraphSearchIndex {
  const refs: SearchRef[] = [];
  const commits: CommitNode[] = [];
  const loaded = new Set<string>();
  for (const commit of history.commits) {
    if (loaded.has(commit.sha)) continue;
    loaded.add(commit.sha);
    commits.push(commit);
  }

  const seen = new Set<string>();
  const addRef = (kind: "branch" | "tag", sha: string, label: string) => {
    const id = `${kind}:${sha}:${label}`;
    if (seen.has(id)) return;
    seen.add(id);
    refs.push({
      id,
      kind,
      sha,
      label,
      loaded: loaded.has(sha),
      normalizedLabel: label.toLowerCase(),
    });
  };

  for (const ref of history.refs) {
    if (ref.type !== "head") addRef(ref.type, ref.sha, ref.name);
  }
  for (const commit of commits) {
    const mergedTip = commit.parents[1];
    if (mergedTip && loaded.has(mergedTip)) {
      const name = mergedBranchName(commit.message);
      if (name) addRef("branch", mergedTip, name);
    }
  }

  return { refs, commits };
}

function refRank({ normalizedLabel }: SearchRef, query: string): number {
  if (normalizedLabel === query) return 0;
  if (normalizedLabel.startsWith(query)) return 2;
  if (normalizedLabel.includes(query)) return 4;
  return -1;
}

function commitRank(commit: CommitNode, query: string): number {
  const sha = commit.sha.toLowerCase();
  if (sha === query) return 1;
  if (sha.startsWith(query)) return 3;
  const subject = commit.message.toLowerCase();
  if (subject.startsWith(query)) return 5;
  if (subject.includes(query) || commit.author.toLowerCase().includes(query)) return 6;
  return -1;
}

export function searchGraph(index: GraphSearchIndex, query: string): GraphSearchResult[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [];

  const ranked: GraphSearchResult[][] = Array.from({ length: RANKS }, () => []);
  for (const ref of index.refs) {
    const rank = refRank(ref, normalized);
    if (rank >= 0 && ranked[rank]!.length < RESULT_LIMIT) ranked[rank]!.push(ref);
  }
  for (const commit of index.commits) {
    const rank = commitRank(commit, normalized);
    if (rank < 0 || ranked[rank]!.length >= RESULT_LIMIT) continue;
    ranked[rank]!.push({
      id: `commit:${commit.sha}`,
      kind: "commit",
      sha: commit.sha,
      label: commit.message,
      author: commit.author,
      loaded: true,
    });
  }
  return ranked.flat().slice(0, RESULT_LIMIT);
}
