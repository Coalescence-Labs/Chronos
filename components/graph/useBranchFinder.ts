"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { FINDER_RESULT_LIMIT, indexBranches, searchBranches, searchDelay, type FinderBranch } from "@/lib/graph/branch-finder";

export function useBranchFinder<T extends FinderBranch>(branches: readonly T[], open: boolean, id: string) {
  const listRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [active, setActive] = useState(0);
  const [limit, setLimit] = useState(FINDER_RESULT_LIMIT);
  const index = useMemo(() => indexBranches(branches), [branches]);
  const delay = searchDelay(branches.length);
  const effectiveQuery = delay ? appliedQuery : query;

  const resetResults = useCallback(() => {
    setActive(0);
    setLimit(FINDER_RESULT_LIMIT);
  }, []);

  const reset = useCallback(() => {
    setQuery("");
    setAppliedQuery("");
    resetResults();
  }, [resetResults]);

  useEffect(() => {
    if (!open || !delay || query === appliedQuery) return;
    const timer = setTimeout(() => {
      setAppliedQuery(query);
      resetResults();
    }, delay);
    return () => clearTimeout(timer);
  }, [open, delay, query, appliedQuery, resetResults]);

  const result = useMemo(
    () => open ? searchBranches(index, effectiveQuery, limit) : null,
    [open, index, effectiveQuery, limit],
  );
  const groups = useMemo(() => result?.groups ?? [], [result]);
  const items = useMemo(() => groups.flatMap((group) => group.items), [groups]);
  const activeIndex = Math.min(active, Math.max(0, items.length - 1));
  const activeBranch = items[activeIndex];
  const activeId = activeBranch ? `${id}-${activeBranch.name}` : undefined;
  const hasMore = Boolean(result && result.shown < result.matched);

  useLayoutEffect(() => {
    if (open && listRef.current) listRef.current.scrollTop = 0;
  }, [open, effectiveQuery]);

  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId]);

  function updateQuery(value: string) {
    setQuery(value);
    if (!delay) {
      setAppliedQuery(value);
      resetResults();
    }
  }

  function loadMore() {
    if (hasMore) setLimit(limit + FINDER_RESULT_LIMIT);
  }

  function handleListScroll(list: HTMLDivElement, threshold: number) {
    if (list.scrollTop + list.clientHeight >= list.scrollHeight - threshold) loadMore();
  }

  function handleInputKeyDown(event: KeyboardEvent<HTMLInputElement>, choose: (branch: T) => void) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      // Resolve Enter against the current input even during the typing pause.
      const branch = effectiveQuery === query ? activeBranch : searchBranches(index, query, 1).groups[0]?.items[0];
      if (branch) choose(branch);
    } else if (items.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      if (step === 1 && activeIndex === items.length - 1 && hasMore) {
        loadMore();
        setActive(activeIndex + 1);
      } else setActive((activeIndex + step + items.length) % items.length);
    } else if (items.length && (event.key === "Home" || event.key === "End")) {
      event.preventDefault();
      setActive(event.key === "Home" ? 0 : items.length - 1);
    }
  }

  return { listRef, query, result, groups, items, activeBranch, activeId, hasMore, setActive, reset, updateQuery, handleListScroll, handleInputKeyDown };
}
