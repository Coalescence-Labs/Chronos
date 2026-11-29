"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { FINDER_RESULT_LIMIT, indexBranches, searchBranches, searchDelay } from "@/lib/graph/branch-finder";
import type { ComparisonBranch } from "@/lib/graph/branch-status";
import styles from "./branch-status.module.css";

export function ComparisonBranchPicker({ choices, selected, onSelect }: {
  choices: readonly ComparisonBranch[];
  selected: ComparisonBranch;
  onSelect: (name: string) => void;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const [limit, setLimit] = useState(FINDER_RESULT_LIMIT);
  const delay = searchDelay(choices.length);
  const effectiveQuery = delay ? appliedQuery : query;
  const index = useMemo(() => indexBranches(choices), [choices]);
  const result = useMemo(
    () => open ? searchBranches(index, effectiveQuery, limit) : null,
    [open, index, effectiveQuery, limit],
  );
  const choicesInView = useMemo(() => result?.groups.flatMap((group) => group.items) ?? [], [result]);
  const activeIndex = Math.min(cursor, choicesInView.length - 1);
  const activeChoice = choicesInView[activeIndex];
  const activeId = activeChoice ? `${id}-${activeChoice.name}` : undefined;

  useEffect(() => {
    if (!open || !delay || query === appliedQuery) return;
    const timer = setTimeout(() => {
      setAppliedQuery(query);
      setCursor(0);
      setLimit(FINDER_RESULT_LIMIT);
    }, delay);
    return () => clearTimeout(timer);
  }, [open, delay, query, appliedQuery]);

  useEffect(() => {
    if (list.current) list.current.scrollTop = 0;
  }, [effectiveQuery]);

  useEffect(() => {
    if (open && activeId) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [open, activeId]);

  const position = () => {
    const button = trigger.current;
    const popover = popup.current;
    if (!button || !popover) return;
    const box = button.getBoundingClientRect();
    const panel = button.closest('[role="complementary"]')?.getBoundingClientRect();
    const viewport = window.visualViewport;
    const viewTop = viewport?.offsetTop ?? 0;
    const viewBottom = viewTop + (viewport?.height ?? window.innerHeight);
    const width = Math.min(272, window.innerWidth - 24, Math.max(180, (panel?.width ?? window.innerWidth) - 24));
    const right = Math.min(window.innerWidth, panel?.right ?? window.innerWidth) - 12;
    const left = Math.max(12, Math.min(box.left, right - width));
    const below = viewBottom - box.bottom - 16;
    const above = box.top - viewTop - 16;
    const placeAbove = below < 220 && above > below;
    popover.style.width = `${width}px`;
    popover.style.left = `${left}px`;
    popover.style.top = placeAbove ? "auto" : `${box.bottom + 4}px`;
    popover.style.bottom = placeAbove ? `${window.innerHeight - box.top + 4}px` : "auto";
    popover.style.maxHeight = `${Math.min(320, placeAbove ? above : below)}px`;
  };

  useEffect(() => {
    if (!open) return;
    const reposition = (event: Event) => {
      if (event.target instanceof Node && popup.current?.contains(event.target)) return;
      position();
    };
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    window.visualViewport?.addEventListener("resize", reposition);
    window.visualViewport?.addEventListener("scroll", reposition);
    return () => {
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
      window.visualViewport?.removeEventListener("resize", reposition);
      window.visualViewport?.removeEventListener("scroll", reposition);
    };
  }, [open]);

  const close = () => {
    popup.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
  };

  const choose = (choice: ComparisonBranch) => {
    onSelect(choice.name);
    close();
  };

  const showMore = () => {
    if (result && result.shown < result.matched) setLimit(result.shown + FINDER_RESULT_LIMIT);
  };

  return (
    <>
      <button
        ref={trigger}
        className={styles.comparisonTrigger}
        type="button"
        popoverTarget={`${id}-picker`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Compare with ${selected.name}`}
        onClick={position}
      >
        <span>{selected.name}</span>
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" aria-hidden="true">
          <path d="m3 4.5 3 3 3-3" />
        </svg>
      </button>
      <div
        id={`${id}-picker`}
        ref={popup}
        popover="auto"
        role="dialog"
        aria-label="Comparison branch"
        className={styles.comparisonPicker}
        onToggle={(event) => {
          const shown = event.newState === "open";
          setOpen(shown);
          if (shown) {
            position();
            input.current?.focus({ preventScroll: true });
          } else {
            setQuery("");
            setAppliedQuery("");
            setCursor(0);
            setLimit(FINDER_RESULT_LIMIT);
          }
        }}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          close();
        }}
      >
        <input
          ref={input}
          className={styles.comparisonInput}
          role="combobox"
          aria-label="Filter branches"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={`${id}-list`}
          aria-activedescendant={activeId}
          placeholder="Filter branches…"
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            if (!delay) {
              setCursor(0);
              setLimit(FINDER_RESULT_LIMIT);
            }
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Enter") {
              event.preventDefault();
              const choice = effectiveQuery === query ? activeChoice : searchBranches(index, query, 1).groups[0]?.items[0];
              if (choice) choose(choice);
            } else if (activeChoice && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
              event.preventDefault();
              const next = activeIndex + (event.key === "ArrowDown" ? 1 : -1);
              if (next >= choicesInView.length && result && result.shown < result.matched) {
                showMore();
                setCursor(next);
              } else setCursor(Math.max(0, Math.min(next, choicesInView.length - 1)));
            }
          }}
        />
        <div
          id={`${id}-list`}
          ref={list}
          role="listbox"
          aria-label="Branches to compare with"
          className={styles.comparisonChoices}
          onScroll={(event) => {
            const el = event.currentTarget;
            if (el.scrollTop + el.clientHeight >= el.scrollHeight - 72) showMore();
          }}
        >
          {result?.groups.map((group) => (
            <div key={group.key} role="group" aria-label={group.label}>
              {group.key !== "matches" && <div className={styles.comparisonGroup}>{group.label}</div>}
              {group.items.map((choice) => (
                <div
                  key={choice.name}
                  id={`${id}-${choice.name}`}
                  role="option"
                  aria-selected={choice.name === selected.name}
                  data-active={choice === activeChoice || undefined}
                  className={styles.comparisonOption}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => choose(choice)}
                >
                  {choice.name}
                </div>
              ))}
            </div>
          ))}
        </div>
        {result?.matched === 0 && <p className={styles.context} role="status">No matching branches.</p>}
      </div>
    </>
  );
}
