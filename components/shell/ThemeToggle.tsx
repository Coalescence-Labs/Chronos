"use client";

import { ThemePreferenceControl } from "./ThemePreferenceControl";

/**
 * Three-state theme control (System / Dark / Light) for guests in the AppShell
 * header. Preference lives in localStorage; boot script in app/layout.tsx
 * applies it pre-paint. On phones it collapses to the active icon.
 */
export function ThemeToggle() {
  return <ThemePreferenceControl variant="header" />;
}
