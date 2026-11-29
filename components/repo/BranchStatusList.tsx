"use client";

import { useId, useMemo, useState } from "react";
import { indexBranchComparison, type DescendantStatus } from "@/lib/graph/branch-status";
import { FINDER_RESULT_LIMIT } from "@/lib/graph/branch-finder";
import type { RepoHistory } from "@/lib/graph";
import { formatRelative } from "@/lib/relative-time";
import { ComparisonBranchPicker } from "./ComparisonBranchPicker";
import styles from "./branch-status.module.css";

interface BranchStatusListProps {
  history: RepoHistory;
  defaultBranch?: string;
  coverageIncomplete?: boolean;
  onJump: (sha: string, name: string) => void;
}

function BranchRow({ branch, now, onJump }: {
  branch: DescendantStatus;
  now: number;
  onJump: BranchStatusListProps["onJump"];
}) {
  const descriptionId = useId();
  const { tip, ahead } = branch;
  const date = Date.parse(tip.date);
  return (
    <li className={styles.row} data-stale={branch.stale || undefined}>
      <button
        type="button"
        className={`${styles.trace} ${styles.name}`}
        aria-label={`Trace ${branch.name}`}
        aria-describedby={descriptionId}
        onClick={() => onJump(branch.sha, branch.name)}
      >
        {branch.name}
      </button>
      <div id={descriptionId} className={styles.details}>
        <span className={styles.metadata}>
          {Number.isFinite(date) && <time dateTime={tip.date}>Last commit {formatRelative(date, now)}</time>}
          {tip.author && <span>{tip.author}</span>}
        </span>
        <span className={styles.stats}>
          <span>{ahead.kind === "lower-bound" && "≥"}{ahead.count.toLocaleString()} ahead</span>
          <span>0 behind</span>
        </span>
      </div>
    </li>
  );
}

export function BranchStatusList({ history, defaultBranch, coverageIncomplete, onJump }: BranchStatusListProps) {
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
      {count > FINDER_RESULT_LIMIT && (
        <div className={styles.pagination} aria-label="Descendant pages" role="group">
          <button type="button" aria-disabled={currentPage === 0} onClick={() => setPage(Math.max(0, currentPage - 1))}>Previous</button>
          <span role="status">{(offset + 1).toLocaleString()}–{Math.min(offset + rows.length, count).toLocaleString()} of {count.toLocaleString()}</span>
          <button type="button" aria-disabled={offset + rows.length >= count} onClick={() => {
            if (offset + rows.length < count) setPage(currentPage + 1);
          }}>Next</button>
        </div>
      )}
      {rows.length ? (
        <ul className={styles.list} aria-label={`Descendants of ${selected.name}`} role="list">
          {rows.map((branch) => <BranchRow key={branch.name} branch={branch} now={now} onJump={onJump} />)}
        </ul>
      ) : <p className={styles.context} role="status">No known descendants.</p>}
    </>
  );
}
