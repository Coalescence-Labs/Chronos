"use client";

import { COMMIT_COLUMNS, setCommitColumn, useCommitColumns } from "@/lib/commit-column-preferences";
import styles from "./account.module.css";

export function CommitColumnPreferences() {
  const columns = useCommitColumns();

  return (
    <fieldset className={styles.commitColumns}>
      <legend>Show on the commit graph</legend>
      {COMMIT_COLUMNS.map(({ key, label }) => (
        <label key={key} className={styles.commitColumn}>
          <input
            type="checkbox"
            checked={columns.includes(key)}
            onChange={(event) => setCommitColumn(key, event.target.checked)}
          />
          {label}
        </label>
      ))}
    </fieldset>
  );
}
