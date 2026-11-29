"use client";

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import { setAgentContextDragData } from "@/lib/agent/chat-context";
import {
  FINDER_RESULT_LIMIT,
  RAIL_RENDER_LIMIT,
  branchCountLabel,
  fitRail,
  formatTipAge,
  indexBranches,
  searchBranches,
  searchDelay,
  stapleRole,
  type ActiveBranch,
  type RailFit,
} from "@/lib/graph";
import { branchColor } from "./geometry";
import styles from "./graph.module.css";

/**
 * One-line ranked catalog of live active branches (COA-811). Staples (default
 * and staging) are pinned; then as many of the most recent branches as fit.
 * The rest collapse into "+N more", which opens a finder over every active
 * branch: filter, grouped by prefix, keyboard-first ("/" opens it).
 */

export interface ActiveBranchRailProps {
  branches: readonly ActiveBranch[];
  tracedTip?: string | null;
  tracedName?: string;
  /**
   * "toggle" (a rail chip): trace it, or clear it if it's already traced.
   * "reveal" (the finder): always go to it — select, trace and scroll.
   */
  onActivate: (branch: ActiveBranch, mode: "toggle" | "reveal") => void;
}

/** Until measured, assume a typical "+NN more" width. */
const MORE_WIDTH_ESTIMATE = 88;

function branchRole(branch: ActiveBranch): "main" | "develop" | undefined {
  const role = stapleRole(branch.name, branch.kind === "default" ? branch.name : undefined);
  return role === "trunk" ? "main" : role;
}

function colorOf(branch: ActiveBranch): string {
  return branchColor(branch.name, branch.lane, branch.kind === "default" ? branch.name : undefined);
}

const isPinned = (branch: ActiveBranch) => branch.kind === "default" || branch.kind === "staging";

/** Resolve a spacing token (e.g. --space-2) to pixels, so JS positioning
 *  uses the same scale as the CSS. */
function tokenPx(name: string, fallback: number): number {
  const root = document.documentElement;
  const raw = getComputedStyle(root).getPropertyValue(name).trim();
  const value = parseFloat(raw);
  if (Number.isNaN(value)) return fallback;
  if (raw.endsWith("rem")) return value * parseFloat(getComputedStyle(root).fontSize);
  return value;
}

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement
  );
}

export function ActiveBranchRail({ branches, tracedTip = null, tracedName, onActivate }: ActiveBranchRailProps) {
  const pinned = useMemo(() => branches.filter(isPinned), [branches]);
  const ranked = useMemo(() => branches.filter((branch) => !isPinned(branch)), [branches]);
  // No screen fits more than RAIL_RENDER_LIMIT chips on one line, so huge
  // repos never render thousands of concealed chips.
  const rendered = useMemo(() => ranked.slice(0, RAIL_RENDER_LIMIT), [ranked]);

  const railRef = useRef<HTMLDivElement>(null);
  const stripRef = useRef<HTMLUListElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const moreWidth = useRef(MORE_WIDTH_ESTIMATE);
  // null = unmeasured (server render / first paint): every chip renders.
  const [fit, setFit] = useState<RailFit | null>(null);

  const measure = useCallback(() => {
    const rail = railRef.current;
    const strip = stripRef.current;
    if (!rail || !strip) return;
    const stripStyle = getComputedStyle(strip);
    const railStyle = getComputedStyle(rail);

    // Natural chip widths (concealed chips are out of flow but measurable),
    // laid end to end with the strip's gap.
    const chipGap = parseFloat(stripStyle.columnGap) || 0;
    let run = 0;
    const ends = (Array.from(strip.children) as HTMLElement[]).map(
      (chip, index) => (run += chip.offsetWidth + (index > 0 ? chipGap : 0)),
    );

    // Room for the strip (+ control): the rail's content box minus the
    // label, pinned staples and divider at their natural widths.
    const gap = parseFloat(railStyle.columnGap) || 0;
    let room = rail.clientWidth - parseFloat(railStyle.paddingLeft) - parseFloat(railStyle.paddingRight);
    for (const child of Array.from(rail.children) as HTMLElement[]) {
      if (child === strip || child === moreRef.current || child === finderRef.current) continue;
      const style = getComputedStyle(child);
      if (style.display === "none") continue;
      room -=
        Math.max(child.offsetWidth, child.scrollWidth) +
        parseFloat(style.marginLeft) +
        parseFloat(style.marginRight) +
        gap;
    }
    // The cap bounds the strip's chips (its box includes ring padding).
    const maxWidth = parseFloat(stripStyle.maxWidth);
    const cap = Number.isFinite(maxWidth)
      ? maxWidth - parseFloat(stripStyle.paddingLeft) - parseFloat(stripStyle.paddingRight)
      : Number.POSITIVE_INFINITY;

    // A hidden control measures 0; keep the last real width.
    if (moreRef.current?.offsetWidth) moreWidth.current = moreRef.current.offsetWidth;
    const truncated = strip.dataset.truncated === "true";
    const next = fitRail(ends, room, moreWidth.current, gap, truncated, cap);
    setFit((prev) => (prev && prev.visible === next.visible && prev.more === next.more ? prev : next));
  }, []);

  useLayoutEffect(() => {
    measure();
  }, [measure, rendered]);

  useEffect(() => {
    const rail = railRef.current;
    if (!rail) return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(rail);
    // Web fonts change chip widths without changing the rail's width.
    let live = true;
    document.fonts?.ready.then(() => live && measure());
    return () => {
      live = false;
      observer.disconnect();
    };
  }, [measure]);

  // The "+N more" control's own label can change width (+3 → +23).
  useLayoutEffect(() => {
    if (fit?.more) measure();
  }, [fit?.more, measure]);

  const visible = fit ? fit.visible : rendered.length;
  const hidden = ranked.slice(visible);
  const hiddenTraced = hidden.some((branch) => branch.tipSha === tracedTip && branch.name === tracedName);

  const chip = (branch: ActiveBranch, concealed = false) => {
    const traced = tracedTip === branch.tipSha && tracedName === branch.name;
    const color = colorOf(branch);
    return (
      <li
        key={branch.name}
        className={styles.branchRailItem}
        data-concealed={concealed || undefined}
        aria-hidden={concealed || undefined}
      >
        <button
          type="button"
          className={styles.branchRailBadge}
          data-kind={branch.kind}
          data-branch-role={branchRole(branch)}
          data-traced={traced || undefined}
          style={{ color, borderColor: color }}
          title={`${branch.name} — jump to tip and trace`}
          aria-pressed={traced}
          tabIndex={concealed ? -1 : undefined}
          draggable
          onDragStart={(event) => {
            setAgentContextDragData(event.dataTransfer, {
              kind: "branch",
              sha: branch.tipSha,
              label: branch.name,
            });
          }}
          onClick={(event) => {
            event.stopPropagation();
            onActivate(branch, "toggle");
          }}
        >
          {branch.name}
        </button>
      </li>
    );
  };

  // ── Finder ────────────────────────────────────────────────────────────
  const finderId = useId();
  const listId = `${finderId}-list`;
  const finderRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  // The query filtering runs on: immediate for small repos, after a typing
  // pause for very large ones (searchDelay).
  const [appliedQuery, setAppliedQuery] = useState("");
  const [active, setActive] = useState(0);
  const [now, setNow] = useState(0);
  // Rows rendered so far; grows a page at a time as the list is scrolled.
  const [limit, setLimit] = useState(FINDER_RESULT_LIMIT);

  const index = useMemo(() => indexBranches(branches), [branches]);
  const delay = searchDelay(branches.length);
  const effectiveQuery = delay === 0 ? query : appliedQuery;

  useEffect(() => {
    if (delay === 0 || query === appliedQuery) return;
    const timer = setTimeout(() => {
      setAppliedQuery(query);
      setActive(0);
      setLimit(FINDER_RESULT_LIMIT);
    }, delay);
    return () => clearTimeout(timer);
  }, [delay, query, appliedQuery]);

  const result = useMemo(
    () => (open ? searchBranches(index, effectiveQuery, limit) : null),
    [open, index, effectiveQuery, limit],
  );
  const hasMore = Boolean(result && result.shown < result.matched);

  // A new query starts at the top, so a deep scroll can't page in a stale tail.
  useLayoutEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [effectiveQuery]);
  const loadMore = useCallback(() => {
    if (hasMore) setLimit((current) => current + FINDER_RESULT_LIMIT);
  }, [hasMore]);
  const groups = useMemo(() => result?.groups ?? [], [result]);
  const flat = useMemo(() => groups.flatMap((group) => group.items), [groups]);
  // Entry stagger order: group headers and rows interleaved, top to bottom.
  const stagger = useMemo(() => {
    const order = new Map<string, number>();
    let n = 0;
    for (const group of groups) {
      order.set(group.key, n++);
      for (const branch of group.items) order.set(branch.name, n++);
    }
    return order;
  }, [groups]);
  const activeIndex = Math.min(active, Math.max(0, flat.length - 1));
  const activeBranch = flat[activeIndex];

  // Sits just inside the card: a --space-2 gap below the rail's bottom
  // border. Over a docked commit inspector it matches that column, inset by
  // the rail's padding on both sides; otherwise it's flush with "+N more"
  // and never wider than the rail's content box.
  const position = useCallback(() => {
    const finder = finderRef.current;
    const rail = railRef.current;
    if (!finder || !rail) return;
    const gap = tokenPx("--space-2", 8);
    const railRect = rail.getBoundingClientRect();
    const railStyle = getComputedStyle(rail);
    const inset = parseFloat(railStyle.paddingRight);
    const contentLeft = railRect.left + parseFloat(railStyle.paddingLeft);
    const contentRight = railRect.right - inset;

    let left: number;
    let right: number;
    const dock = rail.parentElement?.querySelector<HTMLElement>(
      '[role="complementary"][data-open="true"]',
    );
    const dockRect = dock && getComputedStyle(dock).position !== "fixed" ? dock.getBoundingClientRect() : null;
    if (dockRect && dockRect.width > inset * 4) {
      left = dockRect.left + inset;
      right = dockRect.right - inset;
    } else {
      right = moreRef.current?.offsetWidth ? moreRef.current.getBoundingClientRect().right : contentRight;
      left = Math.max(contentLeft, right - 340);
    }

    const top = railRect.bottom + gap;
    const style: CSSProperties = {
      top: `${top}px`,
      right: `${window.innerWidth - right}px`,
      width: `${right - left}px`,
      maxHeight: `${Math.max(0, window.innerHeight - top - gap)}px`,
    };
    Object.assign(finder.style, style);
  }, []);

  // Native popover focusing: an [autofocus] descendant is focused
  // synchronously on show, so keys never race to the trigger.
  useEffect(() => {
    inputRef.current?.setAttribute("autofocus", "");
  }, []);

  // While open, Escape belongs to the finder alone. Capture phase runs before
  // the Agent's window handler (which would close Agent and cancel the
  // popover's own dismissal) and GraphView's selection clear.
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const finder = finderRef.current;
      if (!finder?.matches(":popover-open")) return;
      event.stopImmediatePropagation();
      event.preventDefault();
      finder.hidePopover();
      if (moreRef.current?.offsetWidth) moreRef.current.focus();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  useEffect(() => {
    const finder = finderRef.current;
    if (!finder) return;
    const onBeforeToggle = (event: Event) => {
      if ((event as ToggleEvent).newState !== "open") return;
      position();
      setQuery("");
      setAppliedQuery("");
      setActive(0);
      setLimit(FINDER_RESULT_LIMIT);
      setNow(Date.now());
    };
    const onToggle = (event: Event) => {
      const opening = (event as ToggleEvent).newState === "open";
      setOpen(opening);
      if (opening) inputRef.current?.focus();
    };
    finder.addEventListener("beforetoggle", onBeforeToggle);
    finder.addEventListener("toggle", onToggle);
    return () => {
      finder.removeEventListener("beforetoggle", onBeforeToggle);
      finder.removeEventListener("toggle", onToggle);
    };
  }, [position]);

  useEffect(() => {
    if (!open) return;
    const onResize = () => position();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [open, position]);

  // "/" opens the finder from anywhere that isn't a text field.
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditable(event.target)) return;
      const rail = railRef.current;
      const finder = finderRef.current;
      if (!rail || !finder || rail.offsetParent === null) return; // rail not on screen
      if (finder.matches(":popover-open")) return;
      event.preventDefault();
      finder.showPopover();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (!open || !activeBranch) return;
    document.getElementById(`${finderId}-${activeBranch.name}`)?.scrollIntoView({ block: "nearest" });
  }, [open, activeBranch, finderId]);

  const choose = (branch: ActiveBranch) => {
    onActivate(branch, "reveal");
    finderRef.current?.hidePopover();
  };

  const onFinderKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (flat.length === 0 && event.key !== "Enter") return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      // Arrowing past the last loaded row loads the next page instead of wrapping.
      if (step === 1 && activeIndex === flat.length - 1 && hasMore) {
        loadMore();
        setActive(activeIndex + 1);
        return;
      }
      setActive((activeIndex + step + flat.length) % flat.length);
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      setActive(event.key === "Home" ? 0 : flat.length - 1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      // Mid-debounce, act on what's typed rather than the stale list.
      const target =
        effectiveQuery === query ? activeBranch : searchBranches(index, query, 1).groups[0]?.items[0];
      if (target) choose(target);
    }
  };

  if (branches.length === 0) return null;

  return (
    <div ref={railRef} role="group" className={styles.branchRail} aria-label="Active branches">
      <p className={styles.branchRailLabel} title="Open branches not yet merged into the default branch">
        {branchCountLabel(branches.length)}
      </p>
      {pinned.length > 0 && (
        <ul className={styles.branchRailPinned}>{pinned.map((branch) => chip(branch))}</ul>
      )}
      {pinned.length > 0 && ranked.length > 0 && (
        <span className={styles.branchRailDivider} aria-hidden="true" />
      )}
      <ul
        ref={stripRef}
        className={styles.branchRailList}
        data-truncated={ranked.length > rendered.length || undefined}
      >
        {rendered.map((branch, index) => chip(branch, index >= visible))}
      </ul>
      <button
        ref={moreRef}
        type="button"
        className={styles.branchRailMore}
        hidden={!fit?.more}
        popoverTarget={`${finderId}-finder`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-keyshortcuts="/"
        title="Find a branch (/)"
        data-traced={hiddenTraced || undefined}
        onClick={(event) => event.stopPropagation()}
      >
        +{hidden.length} more
      </button>

      <div
        ref={finderRef}
        id={`${finderId}-finder`}
        popover="auto"
        role="dialog"
        aria-label="Find an active branch"
        className={styles.branchFinder}
      >
        <input
          ref={inputRef}
          className={styles.branchFinderInput}
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={open && activeBranch ? `${finderId}-${activeBranch.name}` : undefined}
          placeholder={`Filter ${branchCountLabel(branches.length)}…`}
          value={query}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => {
            setQuery(event.target.value);
            if (delay === 0) {
              setActive(0);
              setLimit(FINDER_RESULT_LIMIT);
            }
          }}
          onKeyDown={onFinderKeyDown}
        />
        <div
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label="Matching branches"
          className={styles.branchFinderList}
          onScroll={(event) => {
            const list = event.currentTarget;
            // Infinite scroll: load the next page within ~8 rows of the end.
            if (list.scrollTop + list.clientHeight >= list.scrollHeight - 288) loadMore();
          }}
        >
          {open && flat.length === 0 && <p className={styles.branchFinderEmpty}>No branches match</p>}
          {groups.map((group) => (
            <div key={group.key} role="group" aria-labelledby={`${finderId}-g-${group.key}`}>
              <div
                id={`${finderId}-g-${group.key}`}
                className={styles.branchFinderGroup}
                style={{ "--i": stagger.get(group.key) ?? 0 } as CSSProperties}
              >
                {group.label}
                <span className={styles.branchFinderGroupCount}>{group.items.length}</span>
              </div>
              {group.items.map((branch) => {
                const selected = branch === activeBranch;
                return (
                  <div
                    key={branch.name}
                    id={`${finderId}-${branch.name}`}
                    role="option"
                    aria-selected={selected}
                    className={styles.branchFinderItem}
                    style={{ "--i": stagger.get(branch.name) ?? 0 } as CSSProperties}
                    data-appended={(stagger.get(branch.name) ?? 0) > FINDER_RESULT_LIMIT + groups.length || undefined}
                    data-traced={branch.tipSha === tracedTip && branch.name === tracedName || undefined}
                    onPointerMove={() => setActive(flat.indexOf(branch))}
                    onMouseDown={(event) => event.preventDefault()} // keep focus in the input
                    onClick={() => choose(branch)}
                  >
                    <span className={styles.branchFinderDot} style={{ background: colorOf(branch) }} />
                    <span className={styles.branchFinderName}>{branch.name}</span>
                    <span className={styles.branchFinderAge}>{formatTipAge(branch.tipDate, now)}</span>
                  </div>
                );
              })}
            </div>
          ))}
          {result && hasMore && (
            <p className={styles.branchFinderMore} aria-live="polite">
              Showing {result.shown.toLocaleString()} of {result.matched.toLocaleString()} · scroll or type to narrow
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
