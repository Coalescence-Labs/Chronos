"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Surface } from "./Surface";
import styles from "./inspection.module.css";

/**
 * The inspection surface for progressive depth (docs/DESIGN.md): a bottom
 * sheet on phones, a side panel on laptops (or a docked column, see
 * `docked`) — same component, same content.
 * Non-modal: the graph stays interactive behind it.
 *
 * While it collapses, it keeps showing the title and content it had when it
 * closed, so the header doesn't flip to whatever the closed state would say.
 * The content unmounts once the collapse settles.
 */

/** Settles a collapse whose transition never reports (reduced motion). */
const COLLAPSE_FALLBACK_MS = 600;

export interface InspectionSurfaceProps {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  /**
   * Laptop only: sit in-flow as a column of the parent flex container
   * instead of floating at the viewport edge (COA-810). Phones always get the
   * bottom sheet.
   */
  docked?: boolean;
  id?: string;
  closeLabel?: string;
  focusOnOpen?: boolean;
}

export function InspectionSurface({
  open,
  onClose,
  title,
  children,
  docked = false,
  id,
  closeLabel = "Close inspector",
  focusOnOpen = false,
}: InspectionSurfaceProps) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const [last, setLast] = useState({ title, children });
  const [settled, setSettled] = useState(!open);
  if (open && (last.title !== title || last.children !== children)) setLast({ title, children });
  if (open && settled) setSettled(false);
  const shown = open ? { title, children } : last;

  useEffect(() => {
    if (open && focusOnOpen) closeRef.current?.focus();
  }, [open, focusOnOpen]);

  useEffect(() => {
    if (open) return;
    const timer = setTimeout(() => setSettled(true), COLLAPSE_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [open]);

  return (
    <Surface
      id={id}
      level={3}
      padded={false}
      role="complementary"
      aria-label={shown.title}
      aria-hidden={!open}
      inert={!open}
      data-open={open}
      className={docked ? `${styles.surface} ${styles.docked}` : styles.surface}
      onTransitionEnd={(event) => {
        if (!open && event.target === event.currentTarget) setSettled(true);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        onClose();
      }}
    >
      <div className={styles.handle} aria-hidden="true" />
      <header className={styles.header}>
        <h2 className={styles.title}>{shown.title}</h2>
        <button
          ref={closeRef}
          type="button"
          className={styles.close}
          onClick={onClose}
          aria-label={closeLabel}
        >
          ✕
        </button>
      </header>
      <div className={styles.body}>{open || !settled ? shown.children : null}</div>
    </Surface>
  );
}
