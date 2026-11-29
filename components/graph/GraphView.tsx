"use client";

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { setAgentContextDragData } from "@/lib/agent/chat-context";
import { track } from "@/lib/analytics";
import { useCommitColumns } from "@/lib/commit-column-preferences";
import {
  attributeBranches,
  listActiveBranches,
  packShelves,
  pinnedLines,
  stapleRole,
} from "@/lib/graph";
import type { Capsule, EdgeKind, GraphLayout, RepoHistory } from "@/lib/graph";
import type { BranchTraceTarget } from "@/lib/graph/lines";
import { ActiveBranchRail } from "./ActiveBranchRail";
import {
  BASE_EDGE_WIDTH,
  BASE_LANE_WIDTH,
  BASE_NODE_RADIUS,
  BASE_ROW_HEIGHT,
  branchColor,
  edgePath,
} from "./geometry";
import styles from "./graph.module.css";

/**
 * Renders a GraphLayout. Decision #2 (docs/ARCHITECTURE.md): SVG nodes/edges
 * with viewport virtualization — only rows near the scroll window touch the
 * DOM, so a 20k-commit history stays smooth on a phone. Everything stays
 * behind this component's interface (swappable without touching lib/graph)
 * and free of hosted-only APIs so the phase-2 zero-native shell can reuse it.
 *
 * Interaction model:
 * - pan = native scrolling (momentum and scrollbars for free)
 * - zoom = +/− buttons, ctrl/cmd + wheel (trackpad pinch), two-finger pinch
 * - inspect = tap/click a row, or navigate commits in the focused listbox
 * - trace = tap a branch badge, or press Space on a commit's row
 * - merges read by shape, not color alone: merge commits are hollow rings
 */

const OVERSCAN_ROWS = 10;
const MIN_ZOOM = 0.6;
const MAX_ZOOM = 1.75;
const ZOOM_STEP = 1.2;

/** Staple branches render as filled pills in their fixed color (COA-784). */
function branchRole(name: string, defaultBranch?: string): "main" | "develop" | undefined {
  const role = stapleRole(name, defaultBranch);
  return role === "trunk" ? "main" : role;
}

/** A row label: a live ref, or a branch name recovered from a merge commit. */
interface RefLabel {
  name: string;
  type: "branch" | "tag" | "merged";
}

/** Rough pill width (text-xs ≈ 6.2px/char, capped by the 9rem ellipsis). */
function estimateBadgeWidth(name: string): number {
  return Math.min(144, name.length * 6.2 + 18);
}

const SHELF_HEIGHT = 26;

export interface GraphViewProps {
  history: RepoHistory;
  layout: GraphLayout;
  selectedSha?: string | null;
  onSelect?: (sha: string | null) => void;
  graphRef?: (element: HTMLDivElement | null) => void;
  jumpTarget?: { sha: string; sequence: number; focus?: boolean };
  /** Glance-mode capsules (COA-75), keyed by tip sha — drawn as folded pills. */
  capsules?: Map<string, Capsule>;
  /** True briefly while a Glance toggle restructures the graph: edges fade so
   *  they reform instead of snapping while nodes/rows glide to new positions. */
  reflowing?: boolean;
  branchTrace?: BranchTraceTarget | null;
  onBranchTraceChange?: (target: BranchTraceTarget | null) => void;
  /**
   * Soft Agent lens (concept A): SHAs referenced by the latest Graph Q&A answer.
   * Drawn as a quieter selection band than aria-selected — not a cosmic overlay.
   */
  lensShas?: ReadonlySet<string> | readonly string[] | null;
  /**
   * Fired when the rendered window reaches the oldest loaded rows — the
   * hook for lazy paging. Re-fires after new rows arrive if still near the
   * end, so short histories backfill until they outgrow the viewport.
   */
  onNearEnd?: () => void;
  /** API default branch when known — ranks the active-branch rail. */
  defaultBranch?: string;
  /**
   * Show the one-line ranked active-branch rail with its "+N more" finder.
   * Defaults on.
   */
  showActiveBranchRail?: boolean;
  /**
   * Docked beside the scroll area, below the active-branch rail (e.g. the
   * commit inspector, COA-810). It takes width from the message column only:
   * lanes keep their x positions because rows pad by graph width.
   */
  aside?: ReactNode;
}

export function GraphView({
  history,
  layout,
  selectedSha = null,
  onSelect,
  graphRef,
  jumpTarget,
  capsules,
  reflowing = false,
  branchTrace: branchTraceProp,
  onBranchTraceChange,
  lensShas = null,
  onNearEnd,
  defaultBranch,
  showActiveBranchRail = true,
  aside,
}: GraphViewProps) {
  const columns = useCommitColumns();
  const showHash = columns.includes("hash");
  const showAuthor = columns.includes("author");
  const showDate = columns.includes("date");
  const showMetadata = showHash || showAuthor || showDate;
  const viewportRef = useRef<HTMLDivElement>(null);
  const listboxRef = useRef<HTMLDivElement>(null);
  const keyboardHelpId = useId();
  const attachListbox = useCallback((el: HTMLDivElement | null) => {
    listboxRef.current = el;
    graphRef?.(el);
  }, [graphRef]);
  const lastJump = useRef<number | null>(null);
  const zoomRef = useRef(1);
  const pendingScrollTop = useRef<number | null>(null);
  const scrollFrame = useRef(0);
  const [zoom, setZoom] = useState(1);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(640);
  const [listboxFocused, setListboxFocused] = useState(false);

  const rowHeight = BASE_ROW_HEIGHT * zoom;
  const laneWidth = BASE_LANE_WIDTH * zoom;
  const graphWidth = Math.max(layout.laneCount, 1) * laneWidth + laneWidth / 2;
  const rowCount = layout.placements.length;

  const commitsBySha = useMemo(
    () => new Map(history.commits.map((commit) => [commit.sha, commit])),
    [history.commits],
  );
  const { lines, lineBySha } = useMemo(
    () => attributeBranches(history, layout, defaultBranch),
    [history, layout, defaultBranch],
  );

  const activeBranches = useMemo(
    () => listActiveBranches(history, layout, defaultBranch),
    [history, layout, defaultBranch],
  );
  // Every active branch reaches the rail; it fits one line and the rest
  // live in its "+N more" finder (COA-811).
  const railBranches = showActiveBranchRail ? activeBranches : [];

  const labelsBySha = useMemo(() => {
    const map = new Map<string, RefLabel[]>();
    const push = (sha: string, label: RefLabel) => {
      const list = map.get(sha);
      if (list) list.push(label);
      else map.set(sha, [label]);
    };
    for (const ref of history.refs) {
      if (ref.type === "head") continue; // HEAD duplicates the default branch ref
      push(ref.sha, { name: ref.name, type: ref.type });
    }
    // Merged branches keep their recovered name at their tip-most commit.
    for (const line of lines) {
      if (line.source === "merge") push(line.tipSha, { name: line.name, type: "merged" });
    }
    return map;
  }, [history.refs, lines]);

  const selectedRow = useMemo(
    () => (selectedSha ? layout.placements.findIndex((p) => p.sha === selectedSha) : -1),
    [layout.placements, selectedSha],
  );
  const jumpRow = useMemo(
    () => jumpTarget ? layout.placements.findIndex((p) => p.sha === jumpTarget.sha) : -1,
    [layout.placements, jumpTarget],
  );

  const lensSet = useMemo(() => {
    if (!lensShas) return null;
    if (lensShas instanceof Set) return lensShas.size > 0 ? lensShas : null;
    const list = lensShas as readonly string[];
    return list.length > 0 ? new Set(list) : null;
  }, [lensShas]);

  // A named ref can point inside another line. Keep its name and start the
  // trace at its own tip so newer commits on the owning line stay dimmed.
  const [internalTrace, setInternalTrace] = useState<BranchTraceTarget | null>(null);
  const branchTrace = onBranchTraceChange ? branchTraceProp : internalTrace;
  const setBranchTrace = onBranchTraceChange ?? setInternalTrace;
  const tracedLine = branchTrace ? lineBySha.get(branchTrace.tipSha) : undefined;
  const tracedName = branchTrace?.name ?? tracedLine?.name;
  const tracedTip = branchTrace?.name ? branchTrace.tipSha : tracedLine?.tipSha;
  const tracedShas = useMemo(() => {
    if (!tracedTip || !commitsBySha.has(tracedTip)) return null;
    const shas = new Set<string>();
    let sha: string | undefined = tracedTip;
    while (sha && commitsBySha.has(sha) && lineBySha.get(sha) === tracedLine && !shas.has(sha)) {
      shas.add(sha);
      sha = commitsBySha.get(sha)?.parents[0];
    }
    return shas;
  }, [tracedTip, tracedLine, commitsBySha, lineBySha]);
  const isDimmed = (sha: string) => tracedShas !== null && !tracedShas.has(sha);
  // Edge ownership: first-parent edges belong to the child's line; merge
  // edges (and the fork-point join) belong to the merged branch's line.
  const edgeDimmed = (fromSha: string, toSha: string, kind: EdgeKind) =>
    isDimmed(kind === "merge" ? toSha : fromSha);
  const commitColor = (sha: string, lane: number) =>
    branchColor(lineBySha.get(sha)?.name, lane, defaultBranch);

  const toggleTrace = useCallback((tipSha: string, name: string) => {
    setBranchTrace(tracedTip === tipSha && tracedName === name ? null : { tipSha, name });
  }, [tracedTip, tracedName, setBranchTrace]);

  const traceCommit = useCallback(
    (sha: string) => {
      if (sha === tracedTip && tracedName) {
        toggleTrace(sha, tracedName);
        return;
      }
      const line = lineBySha.get(sha);
      if (line) toggleTrace(line.tipSha, line.name);
    },
    [lineBySha, toggleTrace, tracedTip, tracedName],
  );

  // Count a trace whenever a line becomes highlighted (incl. switching lines);
  // clearing (→ null) isn't an interaction. Emitting from an effect is the
  // sanctioned "sync to an external system" pattern, and keeps the toggle
  // reducers side-effect-free.
  useEffect(() => {
    if (tracedTip) track({ name: "interaction", props: { kind: "trace" } });
  }, [tracedTip, tracedName]);

  // Long-press peeks the full (otherwise-ellipsized) subject inline, without
  // opening the commit view — useful on phones where subjects truncate. The
  // expanded row grows and pushes the rows/nodes below it down (real reflow),
  // so `expandedExtra` (measured) feeds the row→y mapping used by both layers.
  const [expandedSha, setExpandedSha] = useState<string | null>(null);
  const [measuredHeight, setMeasuredHeight] = useState(0);
  const expandedRow = useMemo(
    () => (expandedSha ? layout.placements.findIndex((p) => p.sha === expandedSha) : -1),
    [expandedSha, layout.placements],
  );
  // Callback ref on the expanded row measures its grown height in the commit
  // phase (before paint, no flash) — not a layout effect, so no setState-in-
  // effect cascade. The subject font doesn't scale with zoom, so the measured
  // height stays valid; the px gap below is derived against the live rowHeight.
  const measureExpanded = useCallback((el: HTMLDivElement | null) => {
    if (el) setMeasuredHeight(el.offsetHeight);
  }, []);
  const expandedExtra = expandedRow >= 0 ? Math.max(0, measuredHeight - rowHeight) : 0;

  // A long-press peek opening is a "peek" interaction (collapsing isn't).
  useEffect(() => {
    if (expandedSha) track({ name: "interaction", props: { kind: "peek" } });
  }, [expandedSha]);

  const clearAll = useCallback(() => {
    setBranchTrace(null);
    setExpandedSha(null);
    onSelect?.(null);
  }, [onSelect, setBranchTrace]);

  const pressTimer = useRef(0);
  const pressOrigin = useRef<{ x: number; y: number; sha: string } | null>(null);
  const suppressClick = useRef(false);

  const startPress = useCallback((sha: string, event: React.PointerEvent) => {
    pressOrigin.current = { x: event.clientX, y: event.clientY, sha };
    suppressClick.current = false;
    clearTimeout(pressTimer.current);
    pressTimer.current = window.setTimeout(() => {
      suppressClick.current = true; // swallow the click that follows the press
      setExpandedSha((prev) => (prev === sha ? null : sha));
    }, 450);
  }, []);
  const movePress = useCallback((event: React.PointerEvent) => {
    const origin = pressOrigin.current;
    if (origin && Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > 10) {
      clearTimeout(pressTimer.current);
    }
  }, []);
  const endPress = useCallback(() => clearTimeout(pressTimer.current), []);
  useEffect(() => () => clearTimeout(pressTimer.current), []);

  /** Zoom keeping the content under `anchorY` (viewport px) stationary. */
  const setZoomAnchored = useCallback((nextRaw: number, anchorY?: number) => {
    const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, nextRaw));
    const prev = zoomRef.current;
    if (next === prev) return;
    zoomRef.current = next;
    const el = viewportRef.current;
    if (el) {
      const y = anchorY ?? el.clientHeight / 2;
      pendingScrollTop.current = ((el.scrollTop + y) * next) / prev - y;
    }
    setZoom(next);
  }, []);

  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (el && pendingScrollTop.current !== null) {
      el.scrollTop = pendingScrollTop.current;
      pendingScrollTop.current = null;
      setScrollTop(el.scrollTop);
    }
  }, [zoom]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setViewportHeight(el.clientHeight));
    observer.observe(el);
    setViewportHeight(el.clientHeight);
    return () => observer.disconnect();
  }, []);

  // React registers wheel/touch listeners passively; zoom gestures need
  // preventDefault, so attach them directly with { passive: false }.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;

    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return; // plain wheel = native scroll
      event.preventDefault();
      const factor = Math.exp(-event.deltaY * 0.002);
      setZoomAnchored(zoomRef.current * factor, event.clientY - el.getBoundingClientRect().top);
    };

    let pinchDistance = 0;
    const distance = (touches: TouchList) =>
      Math.hypot(
        touches[0]!.clientX - touches[1]!.clientX,
        touches[0]!.clientY - touches[1]!.clientY,
      );
    const onTouchStart = (event: TouchEvent) => {
      pinchDistance = event.touches.length === 2 ? distance(event.touches) : 0;
    };
    const onTouchMove = (event: TouchEvent) => {
      if (event.touches.length !== 2) return;
      event.preventDefault(); // keep the page from pinch-zooming under us
      const next = distance(event.touches);
      if (pinchDistance > 0) {
        const midY =
          (event.touches[0]!.clientY + event.touches[1]!.clientY) / 2 -
          el.getBoundingClientRect().top;
        setZoomAnchored(zoomRef.current * (next / pinchDistance), midY);
      }
      pinchDistance = next;
    };

    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
    };
  }, [setZoomAnchored]);

  // Escape clears trace/selection/peek from anywhere, not just when the graph
  // is focused (you trace a branch, then reach for Escape without clicking in).
  useEffect(() => {
    if (!selectedSha && !tracedTip && !expandedSha) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (event.target instanceof Element && event.target.closest("dialog, [role=dialog], input, textarea, [contenteditable=true]")) return;
      event.preventDefault();
      clearAll();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [selectedSha, tracedTip, expandedSha, clearAll]);

  const handleScroll = useCallback(() => {
    setExpandedSha(null); // a peek doesn't follow the scroll — collapse it
    if (scrollFrame.current) return;
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = 0;
      const el = viewportRef.current;
      if (el) setScrollTop(el.scrollTop);
    });
  }, []);
  useEffect(() => () => cancelAnimationFrame(scrollFrame.current), []);

  const scrollRowIntoView = useCallback((row: number) => {
    const el = viewportRef.current;
    if (!el) return;
    const height = BASE_ROW_HEIGHT * zoomRef.current;
    const top = row * height + (expandedRow >= 0 && row > expandedRow ? expandedExtra : 0);
    if (top < el.scrollTop) el.scrollTop = top;
    else if (top + height > el.scrollTop + el.clientHeight) {
      el.scrollTop = top + height - el.clientHeight;
    }
  }, [expandedRow, expandedExtra]);

  useLayoutEffect(() => {
    if (!jumpTarget || jumpRow < 0 || lastJump.current === jumpTarget.sequence) return;
    lastJump.current = jumpTarget.sequence;
    scrollRowIntoView(jumpRow);
    if (jumpTarget.focus) listboxRef.current?.focus({ preventScroll: true });
  }, [jumpRow, jumpTarget, scrollRowIntoView]);

  /** Scroll so `row` sits at the top — used by pinned badges to jump to a tip. */
  const scrollToRow = useCallback((row: number) => {
    const el = viewportRef.current;
    if (!el) return;
    const top = Math.max(0, row * BASE_ROW_HEIGHT * zoomRef.current - 4);
    const reduce =
      typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollTo({ top, behavior: reduce ? "auto" : "smooth" });
  }, []);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      if (rowCount === 0) return;
      if (event.key === "Escape") {
        if (!selectedSha && !tracedTip && !expandedSha) return;
        event.preventDefault();
        clearAll();
        return;
      }
      const firstVisible = Math.min(rowCount - 1, Math.floor((viewportRef.current?.scrollTop ?? 0) / rowHeight));
      const visibleJump = jumpRow >= firstVisible && jumpRow < firstVisible + Math.ceil(viewportHeight / rowHeight);
      const current = selectedRow >= 0 ? selectedRow : visibleJump ? jumpRow : firstVisible;
      const hasAnchor = selectedRow >= 0 || visibleJump;
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        if (event.repeat) return;
        const sha = layout.placements[current]!.sha;
        if (event.key === " ") traceCommit(sha);
        else onSelect?.(sha);
        scrollRowIntoView(current);
        return;
      }
      const pageRows = Math.max(1, Math.floor(viewportHeight / rowHeight) - 1);
      let next: number;
      switch (event.key) {
        case "ArrowDown":
          next = hasAnchor ? Math.min(rowCount - 1, current + 1) : firstVisible;
          break;
        case "ArrowUp":
          next = hasAnchor ? Math.max(0, current - 1) : firstVisible;
          break;
        case "PageDown":
          next = Math.min(rowCount - 1, current + pageRows);
          break;
        case "PageUp":
          next = Math.max(0, current - pageRows);
          break;
        case "Home":
          next = 0;
          break;
        case "End":
          next = rowCount - 1;
          break;
        default:
          return;
      }
      event.preventDefault();
      onSelect?.(layout.placements[next]!.sha);
      scrollRowIntoView(next);
    },
    [rowCount, viewportHeight, rowHeight, selectedRow, selectedSha, jumpRow, tracedTip, expandedSha, layout.placements, onSelect, scrollRowIntoView, traceCommit, clearAll],
  );

  const startRow = Math.max(0, Math.floor(scrollTop / rowHeight) - OVERSCAN_ROWS);
  const endRow = Math.min(
    rowCount,
    Math.ceil((scrollTop + viewportHeight) / rowHeight) + OVERSCAN_ROWS,
  );
  // An expanded (long-press) row adds `expandedExtra` px; rows and graph nodes
  // below it shift down by that, so both layers reflow together.
  const offsetBelow = (row: number) =>
    expandedRow >= 0 && row > expandedRow ? expandedExtra : 0;
  const rowTop = (row: number) => row * rowHeight + offsetBelow(row);
  const totalHeight = Math.max(
    rowCount * rowHeight + (expandedRow >= 0 ? expandedExtra : 0),
    rowHeight,
  );
  const windowTop = rowTop(startRow);
  const windowHeight = Math.max(rowTop(endRow) - windowTop, rowHeight);

  const xOf = (lane: number) => lane * laneWidth + laneWidth / 2;
  const yOf = (row: number) => rowTop(row) - windowTop + rowHeight / 2;

  const nearEnd = rowCount > 0 && endRow >= rowCount - OVERSCAN_ROWS;
  useEffect(() => {
    if (nearEnd) onNearEnd?.();
  }, [nearEnd, rowCount, onNearEnd]);

  const nodeRadius = Math.max(3.5, BASE_NODE_RADIUS * zoom);
  const edgeWidth = Math.max(1.25, BASE_EDGE_WIDTH * zoom);
  const visiblePlacements = layout.placements.slice(startRow, endRow);
  const firstVisible = Math.min(rowCount - 1, Math.floor(scrollTop / rowHeight));
  const visibleJump = jumpRow >= firstVisible && jumpRow < firstVisible + Math.ceil(viewportHeight / rowHeight);
  const activeRow = selectedRow >= 0 ? selectedRow : listboxFocused && visibleJump ? jumpRow : listboxFocused ? firstVisible : -1;
  const activeSha = activeRow >= startRow && activeRow < endRow ? layout.placements[activeRow]?.sha : undefined;
  const visibleRows = visiblePlacements.map((placed) => {
    const labels = labelsBySha.get(placed.sha);
    const refsLeft = xOf(placed.lane) + nodeRadius + 6;
    const refsWidth = labels?.reduce(
      (width, label) => width + estimateBadgeWidth(label.name),
      (labels.length - 1) * 4,
    ) ?? 0;
    const padLeft = Math.max(graphWidth + 8, labels ? refsLeft + refsWidth + 8 : 0);
    return { placed, labels, refsLeft, padLeft };
  });
  const visibleEdges = layout.edges.filter(
    (edge) => edge.fromRow < endRow && edge.toRow >= startRow,
  );
  const visibleOpenEdges = layout.openEdges.filter(
    (edge) => edge.fromRow >= startRow && edge.fromRow < endRow,
  );

  // Sticky badges (variant B): a branch whose tip scrolled off the top keeps
  // its name pinned to its lane at the top edge while the line is in view.
  const pinned = pinnedLines(lines, scrollTop / rowHeight)
    .map((line) => ({
      line,
      start: xOf(line.lane) + 6,
      width: estimateBadgeWidth(line.name) + 14, // the ↑ glyph
    }))
    .sort((a, b) => a.start - b.start);
  const shelves = packShelves(pinned);

  return (
    <div className={styles.root} data-graph-card="">
      <p id={keyboardHelpId} className={styles.visuallyHidden}>
        Use the arrow keys to inspect commits, Space to trace a branch, and Escape to clear.
      </p>
      <p aria-live="polite" aria-atomic="true" className={styles.visuallyHidden}>
        {tracedShas && tracedName && `Tracing ${tracedName}`}
      </p>
      {railBranches.length > 0 ? (
        <ActiveBranchRail
          branches={railBranches}
          tracedTip={tracedTip}
          tracedName={tracedName}
          onActivate={(branch, mode) => {
            if (mode === "toggle" && tracedTip === branch.tipSha && tracedName === branch.name) {
              setBranchTrace(null);
              if (selectedSha === branch.tipSha) onSelect?.(null);
              return;
            }
            onSelect?.(branch.tipSha);
            setBranchTrace({ tipSha: branch.tipSha, name: branch.name });
            scrollToRow(branch.tipRow);
          }}
        />
      ) : null}
      <div className={styles.content}>
        <div className={styles.scrollArea}>
          <div
            ref={viewportRef}
            className={styles.viewport}
            data-graph-viewport
            onScroll={handleScroll}
            // Clicking empty graph space (rows and badges stopPropagation) clears
            // the selection/trace back to the default view.
            onClick={() => clearAll()}
          >
            {pinned.length > 0 && (
              // Sticky badges: redundant with the real ref rows (which stay the
              // accessible source of truth), so the overlay is aria-hidden;
              // clicking a badge jumps to that branch's tip.
              <div className={styles.pinned} aria-hidden="true">
                {pinned.map(({ line, start }, i) =>
                  shelves[i]! >= 0 ? (
                    <span
                      key={`${line.name}@${line.tipRow}`}
                      className={styles.pinnedBadge}
                      data-pinned={line.name}
                      data-source={line.source}
                      style={{
                        left: start,
                        top: shelves[i]! * SHELF_HEIGHT + 6,
                        color: branchColor(line.name, line.lane, defaultBranch),
                        borderColor: branchColor(line.name, line.lane, defaultBranch),
                      }}
                      title={`${line.name} — jump to the tip`}
                      draggable
                      onDragStart={(event) => {
                        event.stopPropagation();
                        setAgentContextDragData(event.dataTransfer, {
                          kind: "branch",
                          sha: line.tipSha,
                          label: line.name,
                        });
                      }}
                      onClick={(event) => {
                        event.stopPropagation();
                        onSelect?.(line.tipSha);
                        scrollToRow(line.tipRow);
                      }}
                    >
                      ↑ {line.name}
                    </span>
                  ) : null,
                )}
              </div>
            )}
            <div
              className={`${styles.canvas}${reflowing ? ` ${styles.reflowing}` : ""}`}
              style={{ height: totalHeight }}
            >
              <div
                ref={attachListbox}
                className={styles.listbox}
                role="listbox"
                aria-label={`Commit graph, ${rowCount} commits`}
                aria-describedby={keyboardHelpId}
                aria-activedescendant={activeSha ? `gv-${activeSha}` : undefined}
                tabIndex={0}
                onFocus={() => setListboxFocused(true)}
                onBlur={() => setListboxFocused(false)}
                onKeyDown={handleKeyDown}
              >
                <svg
                  className={styles.edges}
                  style={{ top: windowTop }}
                  width={graphWidth}
                  height={windowHeight}
                  aria-hidden="true"
                >
                  {visibleEdges.map((edge) => (
                    <path
                      key={`${edge.fromSha}-${edge.toSha}`}
                      d={edgePath(
                        xOf(edge.fromLane),
                        yOf(edge.fromRow),
                        xOf(edge.viaLane),
                        xOf(edge.toLane),
                        yOf(edge.toRow),
                        rowHeight,
                      )}
                      fill="none"
                      stroke={commitColor(edge.kind === "merge" ? edge.toSha : edge.fromSha, edge.viaLane)}
                      strokeWidth={edgeWidth}
                      strokeLinecap="round"
                      opacity={reflowing ? 0 : edgeDimmed(edge.fromSha, edge.toSha, edge.kind) ? 0.12 : 1}
                    />
                  ))}
                  {visibleOpenEdges.map((edge) => (
                    <line
                      key={`${edge.fromSha}-${edge.toSha}`}
                      x1={xOf(edge.fromLane)}
                      y1={yOf(edge.fromRow)}
                      x2={xOf(edge.fromLane)}
                      y2={yOf(edge.fromRow) + rowHeight * 0.75}
                      stroke={commitColor(edge.fromSha, edge.fromLane)}
                      strokeWidth={edgeWidth}
                      strokeDasharray="2 5"
                      strokeLinecap="round"
                      opacity={reflowing ? 0 : isDimmed(edge.fromSha) ? 0.1 : 0.55}
                    />
                  ))}
                  {visiblePlacements.map((placed) => {
                    // Glance capsule: a folded branch — draw a stadium pill, not a
                    // node, so it reads as "several commits collapsed here".
                    if (capsules?.has(placed.sha)) {
                      const w = nodeRadius * 3.2;
                      const h = nodeRadius * 2;
                      return (
                        <rect
                          key={placed.sha}
                          className={styles.node}
                          x={xOf(placed.lane) - w / 2}
                          y={yOf(placed.row) - h / 2}
                          width={w}
                          height={h}
                          rx={h / 2}
                          fill="var(--bg-elevated)"
                          stroke={commitColor(placed.sha, placed.lane)}
                          strokeWidth={2}
                          strokeDasharray="3 2"
                          opacity={isDimmed(placed.sha) ? 0.18 : 1}
                          style={{ transform: placed.sha === selectedSha ? "scale(1.3)" : undefined }}
                        />
                      );
                    }
                    const isMerge = (commitsBySha.get(placed.sha)?.parents.length ?? 0) > 1;
                    return (
                      <circle
                        key={placed.sha}
                        className={styles.node}
                        cx={xOf(placed.lane)}
                        cy={yOf(placed.row)}
                        r={nodeRadius}
                        fill={isMerge ? "var(--bg-elevated)" : commitColor(placed.sha, placed.lane)}
                        stroke={commitColor(placed.sha, placed.lane)}
                        strokeWidth={isMerge ? 2 : 0}
                        opacity={isDimmed(placed.sha) ? 0.18 : 1}
                        style={{ transform: placed.sha === selectedSha ? "scale(1.6)" : undefined }}
                      />
                    );
                  })}
                </svg>
                {visibleRows.map(({ placed, labels, padLeft }) => {
                  const commit = commitsBySha.get(placed.sha);
                  const capsule = capsules?.get(placed.sha);
                  const rowId = `gv-${placed.sha}`;
                  const description = [
                    labels?.map(({ name }) => name).join(", "),
                    commit && commit.parents.length > 1 ? "Merge commit" : null,
                  ].filter(Boolean).join(". ");
                  return (
                    <div
                      key={placed.sha}
                      id={rowId}
                      ref={placed.sha === expandedSha ? measureExpanded : undefined}
                      role="option"
                      aria-selected={placed.sha === selectedSha}
                      aria-describedby={description ? `${rowId}-description` : undefined}
                      aria-posinset={placed.row + 1}
                      aria-setsize={rowCount}
                      className={`${styles.row}${placed.sha === expandedSha ? ` ${styles.expanded}` : ""}`}
                      data-dimmed={isDimmed(placed.sha) || undefined}
                      data-expanded={placed.sha === expandedSha || undefined}
                      data-lens={lensSet?.has(placed.sha) || undefined}
                      style={{
                        top: rowTop(placed.row),
                        height: placed.sha === expandedSha ? undefined : rowHeight,
                        minHeight: rowHeight,
                        paddingLeft: padLeft,
                      }}
                      onPointerDown={(event) => startPress(placed.sha, event)}
                      onPointerMove={movePress}
                      onPointerUp={endPress}
                      onPointerLeave={endPress}
                      onContextMenu={(event) => event.preventDefault()}
                      onClick={(event) => {
                        event.stopPropagation();
                        if (suppressClick.current) {
                          suppressClick.current = false; // this click ended a long-press
                          return;
                        }
                        // A normal click while a peek is open collapses it first
                        // (clicking any other commit/branch dismisses the expansion).
                        if (expandedSha) setExpandedSha(null);
                        // Graph/lane side highlights the branch; the message/hash
                        // side opens the commit (touch-friendly split, COA mobile).
                        const x = event.clientX - event.currentTarget.getBoundingClientRect().left;
                        if (x < padLeft) traceCommit(placed.sha);
                        else onSelect?.(placed.sha === selectedSha ? null : placed.sha);
                      }}
                    >
                      {labels && placed.sha === expandedSha && (
                        <span className={styles.refsReserve} aria-hidden="true">
                          {labels.map((label) => (
                            <span
                              key={`${label.type}:${label.name}`}
                              className={styles.badge}
                              data-branch-role={label.type === "branch" ? branchRole(label.name, defaultBranch) : undefined}
                              data-ref-type={label.type}
                            >
                              {label.name}
                            </span>
                          ))}
                        </span>
                      )}
                      {capsule && (
                        <span className={styles.capsuleCount}>
                          {capsule.commitCount} commits
                        </span>
                      )}
                      <span
                        className={`${styles.message} ${styles.agentDrag}`}
                        draggable
                        title="Drag into Agent for context"
                        onDragStart={(event) => {
                          event.stopPropagation();
                          if (!commit) return;
                          setAgentContextDragData(event.dataTransfer, {
                            kind: "commit",
                            sha: placed.sha,
                            label: placed.sha.slice(0, 7),
                            message: commit.message.split("\n")[0]?.slice(0, 200),
                          });
                        }}
                      >
                        {commit?.message}
                      </span>
                      {showMetadata && commit && (
                        <span
                          className={`${styles.meta} ${styles.agentDrag}`}
                          draggable
                          title="Drag into Agent for context"
                          onDragStart={(event) => {
                            event.stopPropagation();
                            setAgentContextDragData(event.dataTransfer, {
                              kind: "commit",
                              sha: placed.sha,
                              label: placed.sha.slice(0, 7),
                              message: commit.message.split("\n")[0]?.slice(0, 200),
                            });
                          }}
                        >
                          {[
                            showHash && placed.sha.slice(0, 7),
                            showAuthor && commit.author,
                            showDate && commit.date.slice(0, 10),
                          ].filter(Boolean).join(" · ")}
                        </span>
                      )}
                      {description && <span id={`${rowId}-description`} hidden>{description}</span>}
                    </div>
                  );
                })}
              </div>
              {visibleRows.map(({ placed, labels, refsLeft, padLeft }) => {
                if (!labels) return null;
                const expanded = placed.sha === expandedSha;
                return (
                  <span
                    key={placed.sha}
                    className={`${styles.refs}${expanded ? ` ${styles.expandedRefs}` : ""}`}
                    data-dimmed={isDimmed(placed.sha) || undefined}
                    style={{
                      top: rowTop(placed.row) + (expanded ? 0 : rowHeight / 2),
                      left: expanded ? padLeft : refsLeft,
                    }}
                  >
                    {labels.map((label) => {
                      const role = label.type === "branch" ? branchRole(label.name, defaultBranch) : undefined;
                      const color = role
                        ? branchColor(label.name, placed.lane, defaultBranch)
                        : commitColor(placed.sha, placed.lane);
                      const identity =
                        label.type === "tag"
                          ? undefined
                          : role
                            ? { background: color, borderColor: color, color: "var(--on-accent)" }
                            : { color, borderColor: color };
                      // Tags are point markers; branch/merged labels name a
                      // line, so clicking one traces it (COA-84).
                      if (label.type === "tag") {
                        return (
                          <span
                            key={`${label.type}:${label.name}`}
                            className={styles.badge}
                            data-ref-type={label.type}
                            aria-hidden="true"
                            title={label.name}
                          >
                            {label.name}
                          </span>
                        );
                      }
                      const traced = tracedTip === placed.sha && tracedName === label.name;
                      return (
                        <button
                          key={`${label.type}:${label.name}`}
                          type="button"
                          className={styles.badge}
                          data-ref-type={label.type}
                          data-branch-role={role}
                          data-traced={traced || undefined}
                          title={traced ? `${label.name} — clear trace` : `Trace ${label.name}`}
                          aria-label={traced ? `Clear trace of ${label.name}` : `Trace ${label.name}`}
                          aria-pressed={traced}
                          style={identity}
                          draggable
                          onDragStart={(event) => {
                            event.stopPropagation();
                            setAgentContextDragData(event.dataTransfer, {
                              kind: "branch",
                              sha: placed.sha,
                              label: label.name,
                            });
                          }}
                          onClick={(event) => {
                            event.stopPropagation();
                            if (expanded) setExpandedSha(null);
                            toggleTrace(placed.sha, label.name);
                          }}
                        >
                          {label.name}
                        </button>
                      );
                    })}
                  </span>
                );
              })}
            </div>
          </div>
          <div className={styles.zoomControls}>
            <button
              type="button"
              className={styles.zoomButton}
              aria-label="Zoom out"
              onClick={() => setZoomAnchored(zoomRef.current / ZOOM_STEP)}
            >
              −
            </button>
            <button
              type="button"
              className={`${styles.zoomButton} ${styles.zoomReadout}`}
              aria-label={`${Math.round(zoom * 100)}% Reset zoom`}
              onClick={() => setZoomAnchored(1)}
            >
              {`${Math.round(zoom * 100)}%`}
            </button>
            <button
              type="button"
              className={styles.zoomButton}
              aria-label="Zoom in"
              onClick={() => setZoomAnchored(zoomRef.current * ZOOM_STEP)}
            >
              +
            </button>
          </div>
        </div>
        {aside}
      </div>
    </div>
  );
}
