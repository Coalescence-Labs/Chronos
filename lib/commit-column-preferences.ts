"use client";

import { useSyncExternalStore } from "react";

export const COMMIT_COLUMNS = [
  { key: "hash", label: "Commit hash" },
  { key: "date", label: "Commit date" },
  { key: "author", label: "Commit author" },
] as const;

type CommitColumn = (typeof COMMIT_COLUMNS)[number]["key"];
const storageKey = "chronos-commit-columns";
const listeners = new Set<() => void>();
let fallback: string | undefined;

function readColumns() {
  if (fallback !== undefined) return fallback;
  try {
    return window.localStorage.getItem(storageKey) ?? "";
  } catch {
    return "";
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  function onStorage(event: StorageEvent) {
    if (event.key === storageKey || event.key === null) listener();
  }
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function useCommitColumns() {
  return useSyncExternalStore(subscribe, readColumns, () => "").split(",");
}

export function setCommitColumn(column: CommitColumn, visible: boolean) {
  const current = readColumns().split(",");
  const next = COMMIT_COLUMNS.map(({ key }) => key)
    .filter((key) => key === column ? visible : current.includes(key))
    .join(",");
  try {
    window.localStorage.setItem(storageKey, next);
    fallback = undefined;
  } catch {
    fallback = next;
  }
  for (const listener of listeners) listener();
}
