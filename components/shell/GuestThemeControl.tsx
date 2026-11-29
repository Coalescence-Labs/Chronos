"use client";

import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { ThemeToggle } from "./ThemeToggle";

/**
 * Guest theme control in the header, left of "Sign in". Signed-in users set
 * theme from the profile menu, so it hides while AuthKit resolves (no flash)
 * and once a user is known.
 *
 * When WorkOS is unset, AuthProvider skips AuthKitProvider: never call
 * useAuth() in that mode (e2e / anonymous builds); everyone is a guest.
 */
export function GuestThemeControl() {
  const configured = Boolean(process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI);
  if (!configured) return <ThemeToggle />;
  return <GuestThemeControlAuthed />;
}

function GuestThemeControlAuthed() {
  const { user, loading } = useAuth();
  if (loading || user) return null;
  return <ThemeToggle />;
}
