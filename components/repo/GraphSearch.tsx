"use client";

import { useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, RefObject } from "react";
import { indexGraphSearch, searchGraph } from "@/lib/graph/search";
import type { GraphSearchResult, GraphSearchTarget } from "@/lib/graph/search";
import type { RepoHistory } from "@/lib/graph/types";
import styles from "./graph-search.module.css";

export const SEARCH_LABEL = "Search history";

interface GraphSearchFinderProps {
  history: RepoHistory;
  onJump: (target: GraphSearchTarget) => void;
  inputRef?: RefObject<HTMLInputElement | null>;
  labelledBy?: string;
  /** Fills the docked panel body, keeping the field fixed above scrolling results. */
  docked?: boolean;
}

/**
 * The search field and its results. The same finder renders in the docked
 * panel on laptops and in the modal on phones. It indexes on mount and resets
 * when it unmounts, so it builds nothing while search is closed.
 */
export function GraphSearchFinder({ history, onJump, inputRef, labelledBy, docked = false }: GraphSearchFinderProps) {
  const ownInput = useRef<HTMLInputElement>(null);
  const input = inputRef ?? ownInput;
  const resultsId = `${useId()}-results`;
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const deferredQuery = useDeferredValue(query);
  const index = useMemo(() => indexGraphSearch(history), [history]);
  const results = useMemo(() => searchGraph(index, deferredQuery), [index, deferredQuery]);
  const active = Math.min(cursor, results.length - 1);
  const activeId = active >= 0 ? `${resultsId}-${active}` : undefined;

  useEffect(() => {
    input.current?.focus({ preventScroll: true });
  }, [input]);

  const jump = (result: GraphSearchResult) => {
    if (!result.loaded || query !== deferredQuery) return;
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
    <div className={docked ? `${styles.finder} ${styles.docked}` : styles.finder}>
      <input
        ref={input}
        className={styles.input}
        type="text"
        role="combobox"
        aria-label={labelledBy ? undefined : SEARCH_LABEL}
        aria-labelledby={labelledBy}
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
    </div>
  );
}

/** Lets the opener show search in a docked panel instead of the modal. */
export interface GraphSearchDock {
  open: boolean;
  panelId: string;
  /** Opens (or focuses) the docked finder. Returns false when the layout can't dock, so the modal opens. */
  show: (initiator: HTMLElement | null) => boolean;
  hide: () => void;
}

interface GraphSearchProps {
  history: RepoHistory;
  onJump: (target: GraphSearchTarget) => void;
  dock?: GraphSearchDock;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  className?: string;
}

/** The search trigger and Ctrl/⌘+K shortcut, with the modal finder for phones. */
export function GraphSearch({ history, onJump, dock, triggerRef, className }: GraphSearchProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const ownTrigger = useRef<HTMLButtonElement>(null);
  const trigger = triggerRef ?? ownTrigger;
  const input = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const openId = useId();
  const titleId = `${openId}-title`;
  const dialogId = `${openId}-dialog`;
  const [open, setOpen] = useState(false);

  const show = useCallback((initiator?: HTMLElement) => {
    if (!dialog.current || dialog.current.open) return;
    const active = document.activeElement;
    const previous = initiator ?? (active instanceof HTMLElement && active !== document.body ? active : null);
    if (dock?.show(previous)) return;
    returnFocus.current = previous ?? trigger.current;
    dialog.current.showModal();
    setOpen(true);
  }, [dock, trigger]);

  const close = useCallback((restore: boolean) => {
    dialog.current?.close();
    setOpen(false);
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
  }, [show, trigger]);

  const docked = dock?.open ?? false;

  return (
    <>
      <button
        type="button"
        ref={trigger}
        className={className ?? styles.trigger}
        aria-label={SEARCH_LABEL}
        aria-keyshortcuts="Control+K Meta+K"
        aria-expanded={open || docked}
        aria-controls={docked ? dock!.panelId : open ? dialogId : undefined}
        title={SEARCH_LABEL}
        onClick={(event) => {
          if (docked) dock!.hide();
          else show(event.currentTarget);
        }}
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <circle cx="10.5" cy="10.5" r="5.5" />
          <path d="m15 15 5 5" />
        </svg>
      </button>
      <dialog
        ref={dialog}
        id={dialogId}
        className={styles.dialog}
        aria-labelledby={titleId}
        onCancel={(event) => {
          event.preventDefault();
          close(true);
        }}
      >
        <div className={styles.header}>
          <h2 id={titleId}>{SEARCH_LABEL}</h2>
          <button type="button" className={styles.close} aria-label="Close search" onClick={() => close(true)}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
              <path d="m4 4 8 8m0-8-8 8" />
            </svg>
          </button>
        </div>
        {open && (
          <GraphSearchFinder
            history={history}
            inputRef={input}
            labelledBy={titleId}
            onJump={(target) => {
              close(false);
              onJump(target);
            }}
          />
        )}
      </dialog>
    </>
  );
}
