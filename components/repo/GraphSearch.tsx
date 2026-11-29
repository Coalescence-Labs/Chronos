"use client";

import { useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { indexGraphSearch, searchGraph } from "@/lib/graph/search";
import type { GraphSearchResult, GraphSearchTarget } from "@/lib/graph/search";
import type { RepoHistory } from "@/lib/graph/types";
import styles from "./graph-search.module.css";

interface GraphSearchProps {
  history: RepoHistory;
  onJump: (target: GraphSearchTarget) => void;
  className?: string;
}

export function GraphSearch({ history, onJump, className }: GraphSearchProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const openId = useId();
  const titleId = `${openId}-title`;
  const resultsId = `${openId}-results`;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const deferredQuery = useDeferredValue(query);
  const index = useMemo(() => (open ? indexGraphSearch(history) : null), [open, history]);
  const results = useMemo(() => (index ? searchGraph(index, deferredQuery) : []), [index, deferredQuery]);
  const active = Math.min(cursor, results.length - 1);
  const activeId = active >= 0 ? `${resultsId}-${active}` : undefined;

  const show = useCallback((initiator?: HTMLElement) => {
    if (!dialog.current || dialog.current.open) return;
    const previous = initiator ?? document.activeElement;
    returnFocus.current = previous instanceof HTMLElement && previous !== document.body
      ? previous
      : trigger.current;
    dialog.current.showModal();
    input.current?.focus();
    setOpen(true);
  }, []);

  const close = useCallback((restore: boolean) => {
    dialog.current?.close();
    setOpen(false);
    setQuery("");
    setCursor(0);
    if (restore && returnFocus.current?.isConnected) {
      returnFocus.current.focus({ preventScroll: true });
    }
    returnFocus.current = null;
  }, []);

  useEffect(() => {
    const shortcut = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.shiftKey || event.altKey) return;
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "k") return;
      if (dialog.current?.open) {
        event.preventDefault();
        input.current?.focus();
        return;
      }
      if (!trigger.current?.getClientRects().length || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      show();
    };
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  }, [show]);

  const jump = (result: GraphSearchResult) => {
    if (!result.loaded || query !== deferredQuery) return;
    close(false);
    const { sha, kind, label } = result;
    onJump(kind === "commit" ? { sha, kind } : { sha, kind, name: label });
  };

  const onInputKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || query !== deferredQuery || active < 0) return;
    if (event.key === "Enter") {
      event.preventDefault();
      jump(results[active]!);
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const direction = event.key === "ArrowDown" ? 1 : -1;
      const next = Math.max(0, Math.min(results.length - 1, active + direction));
      setCursor(next);
      document.getElementById(`${resultsId}-${next}`)?.scrollIntoView({ block: "nearest" });
    }
  };

  return (
    <>
      <button
        type="button"
        ref={trigger}
        className={className ?? styles.trigger}
        aria-label="Search history"
        aria-keyshortcuts="Control+K Meta+K"
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Search history"
        onClick={(event) => show(event.currentTarget)}
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <circle cx="10.5" cy="10.5" r="5.5" />
          <path d="m15 15 5 5" />
        </svg>
      </button>
      <dialog
        ref={dialog}
        className={styles.dialog}
        aria-labelledby={titleId}
        onCancel={(event) => {
          event.preventDefault();
          close(true);
        }}
      >
        <div className={styles.header}>
          <h2 id={titleId}>Search history</h2>
          <button type="button" className={styles.close} aria-label="Close search" onClick={() => close(true)}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
              <path d="m4 4 8 8m0-8-8 8" />
            </svg>
          </button>
        </div>
        <input
          ref={input}
          className={styles.input}
          type="text"
          role="combobox"
          aria-labelledby={titleId}
          aria-autocomplete="list"
          aria-expanded={results.length > 0}
          aria-controls={resultsId}
          aria-activedescendant={activeId}
          autoComplete="off"
          spellCheck={false}
          enterKeyHint="go"
          placeholder="Branch, tag, commit, or author"
          value={query}
          onChange={(event) => {
            setQuery(event.currentTarget.value);
            setCursor(0);
          }}
          onKeyDown={onInputKey}
        />
        {query.trim() && query === deferredQuery && results.length === 0 && (
          <p className={styles.empty} role="status">No matches in loaded history.</p>
        )}
        <ul id={resultsId} role="listbox" aria-label="Search results" className={styles.results} hidden={results.length === 0}>
          {results.map((result, row) => (
            <li
              key={result.id}
              id={`${resultsId}-${row}`}
              role="option"
              aria-selected={row === active}
              aria-disabled={!result.loaded || undefined}
              onClick={() => jump(result)}
              className={styles.result}
            >
              <span className={styles.resultText}>
                <span className={styles.label}>{result.label}</span>
                <span className={styles.detail}>
                  {result.author && `${result.author} · `}{result.sha.slice(0, 7)}
                  {!result.loaded && " · tip not loaded"}
                </span>
              </span>
              <span className={styles.kind}>{result.kind}</span>
            </li>
          ))}
        </ul>
      </dialog>
    </>
  );
}
