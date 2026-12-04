"use client";

import { useEffect, useId, useMemo, useState, useSyncExternalStore } from "react";
import {
  describeDeltas, indexBranchComparison, isPartialDelta, type BranchDelta, type LineageStatus,
} from "@/lib/graph/branch-status";
import type { CountState, ExactCounts } from "@/lib/ingest/counts";
import { FINDER_RESULT_LIMIT } from "@/lib/graph/branch-finder";
import type { RepoHistory } from "@/lib/graph";
import { formatRelative } from "@/lib/relative-time";
import { ComparisonBranchPicker } from "./ComparisonBranchPicker";
import styles from "./branch-status.module.css";

interface BranchStatusListProps {
  history: RepoHistory;
  defaultBranch?: string;
  coverageIncomplete?: boolean;
  /** Exact counts from GitHub for rows loaded history can't prove (COA-813). */
  counts?: ExactCounts;
  onJump: (sha: string, name: string) => void;
}

const UNKNOWN_HINT = "Not enough history is loaded to count this side";
const COUNTING = [{ text: "Counting…", unknown: true }];
const noSubscribe = () => () => {};
const noVersion = () => 0;

interface ShownDeltas { ahead: BranchDelta; behind: BranchDelta; pending: boolean }

/** GitHub's exact answer wins; while it's on its way the row says so; otherwise loaded history decides. */
function shownDeltas(branch: LineageStatus, state: CountState | undefined): ShownDeltas {
  if (state && typeof state === "object") {
    return { ahead: { count: state.ahead, kind: "exact" }, behind: { count: state.behind, kind: "exact" }, pending: false };
  }
  return { ahead: branch.ahead, behind: branch.behind, pending: state === "pending" };
}

function BranchRow({ branch, shown, now, onJump }: {
  branch: LineageStatus;
  shown: ShownDeltas;
  now: number;
  onJump: BranchStatusListProps["onJump"];
}) {
  const descriptionId = useId();
  const { tip } = branch;
  const date = Date.parse(tip?.date ?? "");
  const deltas = shown.pending ? COUNTING : describeDeltas(shown.ahead, shown.behind);
  return (
    <li className={styles.row} data-stale={branch.stale || undefined}>
      {tip ? (
        <button
          type="button"
          className={`${styles.trace} ${styles.name}`}
          aria-label={`Trace ${branch.name}`}
          aria-describedby={descriptionId}
          onClick={() => onJump(branch.sha, branch.name)}
        >
          {branch.name}
        </button>
      ) : <span className={styles.name}>{branch.name}</span>}
      <div id={descriptionId} className={styles.details}>
        <span className={styles.metadata}>
          {tip && Number.isFinite(date) && <time dateTime={tip.date}>Last commit {formatRelative(date, now)}</time>}
          {tip?.author && <span>{tip.author}</span>}
        </span>
        <span className={styles.stats}>
          {deltas.map(({ text, unknown }, i) => (
            <span key={text}>
              {i > 0 && <span className={styles.separator} aria-hidden="true">·</span>}
              <span className={unknown ? styles.unknown : undefined} title={unknown ? UNKNOWN_HINT : undefined}>{text}</span>
            </span>
          ))}
        </span>
      </div>
    </li>
  );
}

export function BranchStatusList({ history, defaultBranch, coverageIncomplete, counts, onJump }: BranchStatusListProps) {
  const [now] = useState(() => Date.now());
  const [selectedName, setSelectedName] = useState<string>();
  const [page, setPage] = useState(0);
  const index = useMemo(() => indexBranchComparison(history, defaultBranch), [history, defaultBranch]);
  const selected = (selectedName === undefined ? undefined : index.choice(selectedName)) ?? index.defaultChoice;
  const baseSha = selected?.sha;
  const comparison = useMemo(() => baseSha === undefined ? null : index.compare(baseSha), [index, baseSha]);
  const count = comparison?.count ?? 0;
  const currentPage = Math.min(page, Math.max(0, Math.ceil(count / FINDER_RESULT_LIMIT) - 1));
  const offset = currentPage * FINDER_RESULT_LIMIT;
  const rows = useMemo(() => comparison?.rows(offset, FINDER_RESULT_LIMIT, now) ?? [], [comparison, offset, now]);
  useSyncExternalStore(counts?.subscribe ?? noSubscribe, counts?.getVersion ?? noVersion, noVersion);
  const shown = rows.map((row) => shownDeltas(row, baseSha === undefined ? undefined : counts?.get(baseSha, row.sha)));
  const partial = shown.some(({ ahead, behind, pending }) => !pending && (isPartialDelta(ahead) || isPartialDelta(behind)));
  const baseName = selected?.name;
  // Ask GitHub only for rows whose loaded history can't prove the counts.
  useEffect(() => {
    if (!counts || baseSha === undefined) return;
    const heads = rows.filter(({ ahead, behind }) => isPartialDelta(ahead) || isPartialDelta(behind))
      .map(({ sha, name }) => ({ sha, name }));
    if (heads.length) void counts.request({ sha: baseSha, name: baseName }, heads);
  }, [counts, rows, baseSha, baseName]);

  if (!selected) return <p className={styles.context}>No branch refs loaded.</p>;

  return (
    <>
      <div className={styles.context}>
        <span>Compared with</span>
        <ComparisonBranchPicker
          choices={index.choices}
          selected={selected}
          onSelect={(name) => {
            setSelectedName(name);
            setPage(0);
          }}
        />
      </div>
      {coverageIncomplete && <p className={styles.context}>Showing loaded branches.</p>}
      {partial && <p className={styles.context}>Counts cover loaded history. “+” marks a minimum.</p>}
      {count > FINDER_RESULT_LIMIT && (
        <div className={styles.pagination} aria-label="Pages of related branches" role="group">
          <button type="button" aria-disabled={currentPage === 0} onClick={() => setPage(Math.max(0, currentPage - 1))}>Previous</button>
          <span role="status">{(offset + 1).toLocaleString()}–{Math.min(offset + rows.length, count).toLocaleString()} of {count.toLocaleString()}</span>
          <button type="button" aria-disabled={offset + rows.length >= count} onClick={() => {
            if (offset + rows.length < count) setPage(currentPage + 1);
          }}>Next</button>
        </div>
      )}
      {rows.length ? (
        <ul className={styles.list} aria-label={`Lineage of ${selected.name}`} role="list">
          {rows.map((branch, i) => <BranchRow key={branch.name} branch={branch} shown={shown[i]!} now={now} onJump={onJump} />)}
        </ul>
      ) : <p className={styles.context} role="status">No related branches in loaded history.</p>}
    </>
  );
}
