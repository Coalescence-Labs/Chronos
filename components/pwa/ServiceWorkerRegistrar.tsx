"use client";

import { useEffect } from "react";

/** Session flag so the dev cleanup reloads at most once per tab. */
const DEV_RELOAD_KEY = "chronos-sw-dev-cleanup";

/**
 * Registers the offline app-shell service worker (public/sw.js) in
 * production. The worker caches static shell assets only — never /api
 * responses, which must stay transient (docs/PRIVACY.md).
 *
 * In development it does the opposite: it removes any worker left over from a
 * `bun run start` session on the same origin (localhost:3005). That worker
 * serves /_next/static cache-first because production chunk names are
 * content-hashed, but dev chunk names are not. A leftover worker therefore
 * pins stale CSS/JS under `bun run dev`. One example is the Agent pane
 * stacking under the graph after its layout classes changed (COA-747).
 */
export function ServiceWorkerRegistrar() {
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    if (process.env.NODE_ENV !== "production") {
      void removeDevServiceWorkers();
      return;
    }
    navigator.serviceWorker.register("/sw.js").catch(() => {
      // Install is best-effort; the app works without it.
    });
  }, []);
  return null;
}

async function removeDevServiceWorkers() {
  try {
    const registrations = await navigator.serviceWorker.getRegistrations();
    if (registrations.length === 0) return;
    await Promise.all(registrations.map((registration) => registration.unregister()));
    if ("caches" in window) {
      const keys = await caches.keys();
      await Promise.all(keys.filter((key) => key.startsWith("chronos-")).map((key) => caches.delete(key)));
    }
    // This page's assets came through the old worker: reload once for fresh ones.
    if (navigator.serviceWorker.controller && sessionStorage.getItem(DEV_RELOAD_KEY) !== "1") {
      sessionStorage.setItem(DEV_RELOAD_KEY, "1");
      window.location.reload();
    }
  } catch {
    // Dev-only cleanup is best-effort.
  }
}
