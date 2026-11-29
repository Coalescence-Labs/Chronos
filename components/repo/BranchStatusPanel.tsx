"use client";

import { useId, useMemo, useState } from "react";
import { InspectionSurface } from "@/components/ui/InspectionSurface";
import { branchStatus, type BranchDelta, type BranchStatus } from "@/lib/graph/branch-status";
import type { RepoHistory } from "@/lib/graph";
import { formatRelative } from "@/lib/relative-time";
import styles from "./branch-status.module.css";

interface BranchStatusPanelProps {
  id?: string;
  history: RepoHistory;
  defaultBranch?: string;
  coverageIncomplete?: boolean;
  open: boolean;
  onClose: () => void;
  onJump: (sha: string) => void;
}

function formatDelta(delta: BranchDelta, side: "ahead" | "behind"): string {
  if (!delta) return side === "ahead" ? "Ahead unknown" : "Behind unknown";
  const prefix = delta.kind === "lower-bound" ? "≥" : "";
  return `${prefix}${delta.count.toLocaleString()} ${side}`;
}

function BranchRow({ branch, now, onJump }: {
  branch: BranchStatus;
  now: number;
  onJump: (sha: string) => void;
}) {
  const descriptionId = useId();
  const date = branch.tip ? Date.parse(branch.tip.date) : NaN;
  return (
    <li className={styles.row} data-stale={branch.stale || undefined}>
      {branch.tip ? (
        <button
          type="button"
          className={`${styles.trace} ${styles.name}`}
          aria-label={`Trace ${branch.name}`}
          aria-describedby={descriptionId}
          onClick={() => onJump(branch.sha)}
        >
          {branch.name}
        </button>
      ) : (
        <span className={styles.name}>{branch.name}</span>
      )}
      <div id={descriptionId} className={styles.details}>
        {branch.tip ? (
          <span className={styles.metadata}>
            {Number.isFinite(date) && (
              <time dateTime={branch.tip.date}>Last commit {formatRelative(date, now)}</time>
            )}
            {branch.tip.author && <span>{branch.tip.author}</span>}
          </span>
        ) : (
          <span className={styles.metadata}>Tip not loaded</span>
        )}
        <span className={styles.stats}>
          {branch.isDefault ? <span className={styles.badge}>Default</span> : (
            <>
              {branch.merged && <span className={styles.badge}>Merged by ancestry</span>}
              {branch.ahead || branch.behind ? (
                <>
                  <span>{formatDelta(branch.ahead, "ahead")}</span>
                  <span>{formatDelta(branch.behind, "behind")}</span>
                </>
              ) : <span>Ahead/behind unknown</span>}
            </>
          )}
        </span>
      </div>
    </li>
  );
}

function BranchStatusContents({ history, defaultBranch, coverageIncomplete, onJump }: Pick<
  BranchStatusPanelProps, "history" | "defaultBranch" | "coverageIncomplete" | "onJump"
>) {
  const [now] = useState(() => Date.now());
  const { defaultName, branches } = useMemo(
    () => branchStatus(history, now, defaultBranch),
    [defaultBranch, history, now],
  );

  if (branches.length === 0) {
    return <p className={styles.context}>No branch refs loaded.</p>;
  }
  return (
    <>
      {(coverageIncomplete || defaultName) && (
        <p className={styles.context}>
          {coverageIncomplete && <span>Showing loaded branches.</span>}
          {defaultName && <span>Compared with <strong>{defaultName}</strong>.</span>}
        </p>
      )}
      <ul className={styles.list} role="list">
        {branches.map((branch) => <BranchRow key={branch.name} branch={branch} now={now} onJump={onJump} />)}
      </ul>
    </>
  );
}

export function BranchStatusPanel({
  id, open, onClose, history, defaultBranch, coverageIncomplete, onJump,
}: BranchStatusPanelProps) {
  return (
    <InspectionSurface id={id} open={open} onClose={onClose} title="Branches" closeLabel="Close branches" focusOnOpen>
      {open && (
        <BranchStatusContents
          history={history}
          defaultBranch={defaultBranch}
          coverageIncomplete={coverageIncomplete}
          onJump={onJump}
        />
      )}
    </InspectionSurface>
  );
}
