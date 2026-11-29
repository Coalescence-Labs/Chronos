"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { Surface } from "./Surface";
import styles from "./inspection.module.css";

/**
 * The inspection surface for progressive depth (docs/DESIGN.md): a bottom
 * sheet on phones, a side panel on laptops — same component, same content.
 * Non-modal: the graph stays interactive behind it.
 */

export interface InspectionSurfaceProps {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  id?: string;
  closeLabel?: string;
  focusOnOpen?: boolean;
}

export function InspectionSurface({
  open, onClose, title, children, id, closeLabel = "Close inspector", focusOnOpen = false,
}: InspectionSurfaceProps) {
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (open && focusOnOpen) closeRef.current?.focus();
  }, [open, focusOnOpen]);

  return (
    <Surface
      id={id}
      level={3}
      padded={false}
      role="complementary"
      aria-label={title}
      aria-hidden={!open}
      inert={!open}
      data-open={open}
      className={styles.surface}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        onClose();
      }}
    >
      <div className={styles.handle} aria-hidden="true" />
      <header className={styles.header}>
        <h2 className={styles.title}>{title}</h2>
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
      <div className={styles.body}>{children}</div>
    </Surface>
  );
}
