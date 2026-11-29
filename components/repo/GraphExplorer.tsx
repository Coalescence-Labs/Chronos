"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { GraphView } from "@/components/graph/GraphView";
import { CopyButton } from "@/components/ui/CopyButton";
import { InspectionSurface } from "@/components/ui/InspectionSurface";
import { layoutMsBucket, sizeBucket, track } from "@/lib/analytics";
import type { SizeBucket } from "@/lib/analytics";
import { attributeBranches, canApplyGlance, DEFAULT_MAX_LANES, layoutGraph } from "@/lib/graph";
import type { AgentBranchFocus } from "@/lib/agent/chat-context";
import {
  toggleAgentShaHighlight,
  toggleAgentTipHighlight,
} from "@/lib/agent/gen-ui";
import type { Capsule, GlanceResult, RepoHistory } from "@/lib/graph";
import type { GlanceWorkerClient } from "./glance-worker-client";
import { AgentMark } from "@/components/agent/AgentMark";
import { RepoAgentChrome } from "@/components/agent/RepoAgentChrome";
import {
  AGENT_PRIVATE_CONTROL_LABEL,
  AGENT_PRIVATE_UI_HINT,
} from "@/lib/agent/public-repo-copy";
import styles from "./repo.module.css";

/**
 * The presentational half of the repo view: header + hybrid lane layout +
 * GraphView + the inspection surface for the selected commit. Takes a ready
 * RepoHistory, so it serves both the live screen (RepoScreen feeds it
 * progressively) and /demo (synthetic history, no network).
 *
 * Layout runs synchronously in useMemo — the perf test on the 20k-commit
 * fixture keeps it inside budget. Glance runs on demand in a worker.
 */

const PHONE_MAX_LANES = 8;
const PHONE_BREAKPOINT = 700;

const NO_CAPSULES: Map<string, Capsule> = new Map();

interface GlanceState {
  repoKey: string;
  request: number;
  history: RepoHistory;
  defaultBranch?: string;
  result?: GlanceResult;
  failed?: boolean;
}

export interface GraphExplorerProps {
  history: RepoHistory;
  owner: string;
  repo: string;
  /** GitHub/API default branch when known (COA-211); Glance falls back to heuristic. */
  defaultBranch?: string;
  /** When true, Agent skips starters/chat (public-only beta). */
  repoPrivate?: boolean;
  status?: ReactNode;
  /** Forwarded to GraphView for lazy paging. */
  onNearEnd?: () => void;
  /** Re-sync branch tips (COA-100); omitted on /demo (no network). */
  onRefresh?: () => void;
  refreshing?: boolean;
}

export function GraphExplorer({
  history,
  owner,
  repo,
  defaultBranch,
  repoPrivate = false,
  status,
  onNearEnd,
  onRefresh,
  refreshing = false,
}: GraphExplorerProps) {
  const [selectedSha, setSelectedSha] = useState<string | null>(null);
  const [tracedTip, setTracedTip] = useState<string | null>(null);
  const [lensShas, setLensShas] = useState<string[]>([]);
  const [desktopAgentOpen, setDesktopAgentOpen] = useState(false);
  const [glance, setGlance] = useState(false);
  const [glanceRequest, setGlanceRequest] = useState(0);
  const [reflowing, setReflowing] = useState(false);
  const [maxLanes, setMaxLanes] = useState(DEFAULT_MAX_LANES);
  const glanceClientRef = useRef<GlanceWorkerClient | null>(null);
  const [glanceState, setGlanceState] = useState<GlanceState | null>(null);
  const repoKey = `${owner}/${repo}`;
  const canGlance = useMemo(() => canApplyGlance(history, defaultBranch), [history, defaultBranch]);
  const currentGlance = glanceState?.repoKey === repoKey && glanceState.history === history && glanceState.defaultBranch === defaultBranch
    ? glanceState : null;
  const displayedGlance = currentGlance ?? (glanceState?.repoKey === repoKey && glanceState.request === glanceRequest ? glanceState : null);
  const active = glance && canGlance && displayedGlance?.result?.applied === true;
  const busy = glance && canGlance && !currentGlance?.result;
  const glanceFailed = !glance && currentGlance?.failed;
  const view = active ? displayedGlance.result!.history : history;
  const capsules = active ? displayedGlance.result!.capsules : NO_CAPSULES;

  useEffect(() => {
    if (!glance || !canGlance) return;
    let current = true;
    const fail = () => {
      if (!current) return;
      current = false;
      glanceClientRef.current?.cancel();
      setGlanceState({ repoKey, request: glanceRequest, history, defaultBranch, failed: true });
      setGlance(false);
    };
    const timer = setTimeout(fail, 15_000);
    const calculate = async () => {
      const { GlanceWorkerClient } = await import("./glance-worker-client");
      if (!current) return;
      const client = glanceClientRef.current ??= new GlanceWorkerClient();
      const result = await client.calculate(history, defaultBranch);
      clearTimeout(timer);
      if (current) setGlanceState({ repoKey, request: glanceRequest, history, defaultBranch, result });
    };
    calculate().catch((error: Error) => {
      if (!current || error.name === "AbortError") return;
      clearTimeout(timer);
      fail();
    });
    return () => {
      current = false;
      clearTimeout(timer);
      glanceClientRef.current?.cancel();
    };
  }, [glance, canGlance, history, defaultBranch, repoKey, glanceRequest]);

  useEffect(() => () => {
    glanceClientRef.current?.dispose();
    glanceClientRef.current = null;
  }, []);

  useEffect(() => {
    const update = () =>
      setMaxLanes(window.innerWidth < PHONE_BREAKPOINT ? PHONE_MAX_LANES : DEFAULT_MAX_LANES);
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  // Toggling Glance restructures the graph: rows/nodes glide to new positions
  // while the edges (whose paths can't tween) fade out and reform. `reflowing`
  // marks that brief window. Skips the initial mount.
  const mountedRef = useRef(false);
  useEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true;
      return;
    }
    setReflowing(true);
    const timer = setTimeout(() => setReflowing(false), 280);
    return () => clearTimeout(timer);
  }, [active]);

  // A commit opening in the inspector is an "inspect" interaction (whether via
  // click, keyboard, or a pinned-badge jump); deselecting (→ null) isn't.
  useEffect(() => {
    if (selectedSha) track({ name: "interaction", props: { kind: "inspect" } });
  }, [selectedSha]);

  const layout = useMemo(() => layoutGraph(view, { maxLanes }), [view, maxLanes]);

  const [seenRepoKey, setSeenRepoKey] = useState(repoKey);
  if (seenRepoKey !== repoKey) {
    setSeenRepoKey(repoKey);
    setTracedTip(null);
    setLensShas([]);
  }

  const focusedBranch = useMemo((): AgentBranchFocus | null => {
    if (!tracedTip) return null;
    // Same attribution as the graph (default branch claims shared history
    // first), so "focused" names the branch the user actually sees traced.
    const { lineBySha } = attributeBranches(view, layout, defaultBranch);
    const line = lineBySha.get(tracedTip);
    return line ? { name: line.name, tipSha: line.tipSha } : null;
  }, [tracedTip, view, layout, defaultBranch]);

  // Layout cost (COA-98): report once per size bucket reached this mount — as a
  // live repo streams in (100 → 2k → …) we capture cost at each scale, and for
  // a static history (demo / fully-loaded) exactly once. The measurement runs
  // its own timed layout pass inside the effect (where impure timing is fine —
  // useMemo must stay pure); deduping keeps it to a handful of passes total.
  const reportedSizesRef = useRef<Set<SizeBucket>>(new Set());
  useEffect(() => {
    const size = sizeBucket(view.commits.length);
    if (reportedSizesRef.current.has(size)) return;
    reportedSizesRef.current.add(size);
    const start = performance.now();
    layoutGraph(view, { maxLanes });
    track({
      name: "layout_cost",
      props: { ms_bucket: layoutMsBucket(performance.now() - start), size_bucket: size },
    });
  }, [view, maxLanes]);

  const selected = useMemo(
    () => (selectedSha ? view.commits.find((c) => c.sha === selectedSha) : undefined),
    [view, selectedSha],
  );
  const selectedRefs = useMemo(
    () =>
      selectedSha
        ? view.refs.filter((ref) => ref.sha === selectedSha && ref.type !== "head")
        : [],
    [view, selectedSha],
  );

  return (
    <RepoAgentChrome
      owner={owner}
      repo={repo}
      history={view}
      defaultBranch={defaultBranch}
      repoPrivate={repoPrivate}
      selectedSha={selectedSha}
      focusedBranch={focusedBranch}
      desktopOpen={repoPrivate ? false : desktopAgentOpen}
      onDesktopOpenChange={(open) => {
        if (repoPrivate) return;
        setDesktopAgentOpen(open);
      }}
      onLensChange={(lens) => {
        setLensShas(lens?.shas ?? []);
        // Sync with existing focus when the answer names a single grounded branch tip.
        if (lens?.branches.length === 1) {
          const name = lens.branches[0]!;
          const ref = view.refs.find(
            (r) => r.type === "branch" && r.name.toLowerCase() === name.toLowerCase(),
          );
          if (ref) setTracedTip(ref.sha);
        }
      }}
      onCommitActivate={(sha) => {
        const next = toggleAgentShaHighlight(selectedSha, sha);
        setSelectedSha(next);
        // Click-driven highlight: second click clears soft lens too.
        setLensShas(next ? [next] : []);
      }}
      onBranchActivate={(name, tipSha) => {
        const resolved =
          tipSha ??
          view.refs.find((r) => r.type === "branch" && r.name.toLowerCase() === name.toLowerCase())
            ?.sha;
        if (!resolved) return;
        const next = toggleAgentTipHighlight(tracedTip, resolved);
        setTracedTip(next);
        setLensShas(next ? [next] : []);
      }}
    >
    <div className={styles.screen}>
      <header className={styles.header}>
        <h1 className={styles.repoName}>
          {owner}
          <span className={styles.repoSlash}>/</span>
          {repo}
        </h1>
        {(status || busy || glanceFailed) && (
          <p className={styles.status} role="status">
            {status}
            {(busy || glanceFailed) && status && " · "}
            {busy && "preparing Glance…"}
            {glanceFailed && "couldn't apply Glance · try again"}
          </p>
        )}
        <div className={styles.actions}>
          {(repoPrivate || !desktopAgentOpen) && (
            <button
              type="button"
              className={
                repoPrivate
                  ? `${styles.agentToggle} ${styles.agentToggleDisabled}`
                  : styles.agentToggle
              }
              onClick={() => {
                if (repoPrivate) return;
                setDesktopAgentOpen(true);
              }}
              disabled={repoPrivate}
              aria-disabled={repoPrivate || undefined}
              aria-label={repoPrivate ? AGENT_PRIVATE_CONTROL_LABEL : "Open Chronos Agent"}
              title={repoPrivate ? AGENT_PRIVATE_UI_HINT : "Open Chronos Agent"}
            >
              <span className={styles.agentToggleMark} aria-hidden="true">
                <AgentMark size={16} />
              </span>
              Agent
            </button>
          )}
          <button
            type="button"
            className={`${styles.glanceToggle} ${styles.glanceHoverB}`}
            aria-pressed={active}
            aria-busy={busy}
            disabled={!canGlance}
            title={
              canGlance
                ? "Hide merged branches and collapse staged ones"
                : "Glance needs an identifiable default branch"
            }
            onClick={() => {
              track({ name: "interaction", props: { kind: "glance" } });
              if (!glance) setGlanceRequest((request) => request + 1);
              setGlance((on) => !on);
            }}
          >
            Glance
          </button>
          {onRefresh && (
            <button
              type="button"
              className={styles.refreshButton}
              onClick={onRefresh}
              disabled={refreshing}
              aria-busy={refreshing}
              aria-label="Refresh — re-sync branch tips"
              title="Refresh — re-sync branch tips"
            >
              <RefreshIcon spinning={refreshing} />
            </button>
          )}
        </div>
      </header>
      <GraphView
        history={view}
        layout={layout}
        capsules={capsules}
        reflowing={reflowing}
        selectedSha={selectedSha}
        onSelect={setSelectedSha}
        tracedTip={tracedTip}
        onTracedTipChange={setTracedTip}
        lensShas={lensShas}
        onNearEnd={onNearEnd}
        defaultBranch={defaultBranch}
        aside={
          <InspectionSurface
            docked
            open={selected !== undefined}
            onClose={() => setSelectedSha(null)}
            title={selected ? `Commit ${selected.sha.slice(0, 7)}` : "Commit"}
          >
            {selected && (
              <dl className={styles.details}>
                <dt>Message</dt>
                <dd>{selected.message}</dd>
                <dt>Author</dt>
                <dd>{selected.author}</dd>
                <dt>Date</dt>
                <dd>{new Date(selected.date).toLocaleString()}</dd>
                <dt>SHA</dt>
                <dd>
                  <CopyButton value={selected.sha} label="Copy full SHA">
                    {selected.sha}
                  </CopyButton>
                </dd>
                <dt>{selected.parents.length === 1 ? "Parent" : "Parents"}</dt>
                <dd className={styles.mono}>
                  {selected.parents.length === 0
                    ? "none (root commit)"
                    : selected.parents.map((p) => p.slice(0, 7)).join(", ")}
                </dd>
                {selectedRefs.length > 0 && (
                  <>
                    <dt>Refs</dt>
                    <dd>{selectedRefs.map((ref) => ref.name).join(", ")}</dd>
                  </>
                )}
              </dl>
            )}
          </InspectionSurface>
        }
      />
    </div>
    </RepoAgentChrome>
  );
}

/** Circular-arrow glyph; spins while a refresh is in flight (reduced-motion
 * neutralizes the spin via the global override in globals.css). */
function RefreshIcon({ spinning }: { spinning: boolean }) {
  return (
    <svg
      className={spinning ? styles.spin : undefined}
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 12a9 9 0 1 1-2.64-6.36" />
      <path d="M21 3v6h-6" />
    </svg>
  );
}
