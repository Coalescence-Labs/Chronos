import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { storeGitHubCredentials } from "@/lib/github-app/credential-store";
import { withAuth } from "@workos-inc/authkit-nextjs";
import { isAuthConfigured } from "@/lib/auth";
import {
  buildGitHubAppInstallUrl,
  fetchInstallationAccount,
  GITHUB_APP_PERMISSIONS,
  GITHUB_COOKIE_POSTURE,
  isGitHubAppConfigured,
  peekGitHubInstallBinding,
  saveGitHubAppSession,
  writeGitHubInstallMetadata,
  createInstallState,
} from "@/lib/github-app";
import { mergeGitHubInstallation } from "@/lib/github-app/bindings";
import {
  assertGitHubUserInstallation,
  buildGitHubUserAuthorizeUrl,
  exchangeGitHubUserCode,
  readGitHubConnectState,
  sealGitHubConnectState,
  createGitHubCodeVerifier,
} from "@/lib/github-app/user-auth";
import { readGitHubAuthorizationVersion, INITIAL_GITHUB_AUTHORIZATION_VERSION } from "@/lib/github-app/workos-metadata";
import { enforceRequestLimitAsync } from "@/lib/security/request";
import { IngestError } from "@/lib/ingest/errors";
import { sanitizeReturnPath } from "@/lib/auth/return-to";
import { GitHubInstallationReadError } from "@/lib/github-app/install";

/** The saved installation is gone (removed/uninstalled) or not this user's to use. */
function installationUnusable(error: unknown): boolean {
  if (error instanceof IngestError) return error.code === "access-denied";
  return error instanceof GitHubInstallationReadError && (error.status === 403 || error.status === 404);
}

/**
 * GET /api/github/callback — GitHub App setup redirect after install.
 * Seals installationId (+ account login) into encrypted httpOnly gh-session.
 * Never returns tokens. Configure this path as the App Setup URL.
 */
export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const accountUrl = new URL("/account", request.url);

  if (!isAuthConfigured() || !isGitHubAppConfigured()) {
    accountUrl.searchParams.set("github", "error");
    return NextResponse.redirect(accountUrl);
  }

  const { user } = await withAuth({ ensureSignedIn: false });
  if (!user) {
    return NextResponse.redirect(
      new URL("/sign-in?returnTo=%2Faccount", request.url),
    );
  }

  const state = url.searchParams.get("state");
  const jar = await cookies();
  const pending = await readGitHubConnectState(jar.get(GITHUB_COOKIE_POSTURE.stateCookieName)?.value);
  if (
    !state || state !== pending.state || pending.workosUserId !== user.id || !pending.redirectUri
  ) {
    accountUrl.searchParams.set("github", "error");
    return NextResponse.redirect(accountUrl);
  }

  jar.delete(GITHUB_COOKIE_POSTURE.stateCookieName);

  if (url.searchParams.has("error")) {
    accountUrl.searchParams.set("github", "denied");
    return NextResponse.redirect(accountUrl);
  }

  if (url.searchParams.get("setup_action") === "request") {
    accountUrl.searchParams.set("github", "pending");
    return NextResponse.redirect(accountUrl);
  }

  try {
    await enforceRequestLimitAsync(request, user.id, "connection");
    const authorizationVersion = await readGitHubAuthorizationVersion(user.id);
    if (authorizationVersion !== (pending.authorizationVersion ?? INITIAL_GITHUB_AUTHORIZATION_VERSION)) {
      throw new Error("GitHub authorization changed while connecting");
    }
    if (pending.stage === "install") {
      const installationId = Number(url.searchParams.get("installation_id"));
      if (!Number.isSafeInteger(installationId) || installationId <= 0) throw new Error("Invalid installation");
      const authorize = {
        state: createInstallState(), workosUserId: user.id, stage: "authorize" as const,
        installationId, redirectUri: pending.redirectUri,
        codeVerifier: createGitHubCodeVerifier(), authorizationVersion,
        ...(pending.returnTo ? { returnTo: pending.returnTo } : {}),
      };
      jar.set(GITHUB_COOKIE_POSTURE.stateCookieName, await sealGitHubConnectState(authorize), {
        httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production" ||
          new URL(pending.redirectUri).protocol === "https:", path: "/", maxAge: 600,
      });
      return NextResponse.redirect(buildGitHubUserAuthorizeUrl(authorize));
    }
    const installationId = pending.installationId;
    const code = url.searchParams.get("code");
    if (pending.stage !== "authorize" || !installationId || !code || !pending.codeVerifier) throw new Error("Invalid authorization");
    const credentials = await exchangeGitHubUserCode(code, pending.redirectUri, pending.codeVerifier);
    const existing = await peekGitHubInstallBinding(user.id);
    let account: Awaited<ReturnType<typeof fetchInstallationAccount>>;
    try {
      await assertGitHubUserInstallation(credentials.userAccessToken!, installationId);
      account = await fetchInstallationAccount(installationId);
    } catch (error) {
      // "Reconnect GitHub" targets the saved installation. If it was removed
      // or this user lost access, send them through GitHub's install page
      // once (without the reconnect flag, so this can't loop) instead of
      // failing every retry with no way back but Disconnect.
      if (!pending.reconnect || !installationUnusable(error)) throw error;
      const install = {
        state: createInstallState(), workosUserId: user.id, stage: "install" as const,
        redirectUri: pending.redirectUri, authorizationVersion,
        ...(pending.returnTo ? { returnTo: pending.returnTo } : {}),
      };
      jar.set(GITHUB_COOKIE_POSTURE.stateCookieName, await sealGitHubConnectState(install), {
        httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production" ||
          new URL(pending.redirectUri).protocol === "https:", path: "/", maxAge: 600,
      });
      return NextResponse.redirect(buildGitHubAppInstallUrl({ state: install.state }));
    }
    // Re-entering via "Change repos" updates the same installation — keep its original date.
    const session = mergeGitHubInstallation(existing, {
      installationId: account.installationId,
      accountLogin: account.accountLogin,
      accountType: account.accountType,
      workosUserId: user.id,
      connectedAt: new Date().toISOString(),
      permissions: GITHUB_APP_PERMISSIONS.join(","),
      ...credentials,
      authorizationVersion,
    });
    // Save credentials only after the authoritative binding accepts this authorization.
    await writeGitHubInstallMetadata(user.id, { ...session, additionalInstallations: undefined });
    // Durable copy (WorkOS Vault) so the connection survives sign-out, new
    // devices and cookie loss; the cookie stays as the per-browser cache.
    await storeGitHubCredentials(user.id, { ...credentials, authorizationVersion });
    await saveGitHubAppSession(session);
    if (pending.returnTo) {
      return NextResponse.redirect(new URL(sanitizeReturnPath(pending.returnTo), request.url));
    }
    accountUrl.searchParams.set("github", "connected");
    return NextResponse.redirect(accountUrl);
  } catch (error) {
    accountUrl.searchParams.set("github", error instanceof IngestError && error.code === "access-denied"
      ? "access-denied" : error instanceof IngestError && error.code === "too-large" ? "connection-limit"
      : error instanceof IngestError && error.code === "rate-limited" ? "unavailable" : "error");
    return NextResponse.redirect(accountUrl);
  }
}
