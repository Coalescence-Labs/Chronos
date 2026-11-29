import { createHash } from "node:crypto";
import { isAuthConfigured } from "@/lib/auth/config";
import { isGitHubAppConfigured } from "./config";
import { readGitHubAppSessionForUser, saveGitHubAppSession } from "./session";
import { readGitHubInstallMetadata, INITIAL_GITHUB_AUTHORIZATION_VERSION } from "./workos-metadata";
import type { GitHubAppSessionData } from "./types";
import { IngestError } from "@/lib/ingest/errors";
import {
  readStoredGitHubCredentialsResult,
  storeGitHubCredentials,
  type GitHubUserCredentialFields,
  type StoredGitHubCredentialsRead,
} from "./credential-store";

export async function peekGitHubInstallBinding(
  workosUserId: string | null | undefined,
): Promise<GitHubAppSessionData | undefined> {
  if (!workosUserId || !isAuthConfigured()) return undefined;
  const binding = await readGitHubInstallMetadata(workosUserId);
  return binding ? { ...binding, workosUserId } : undefined;
}

/**
 * A valid cookie already confirmed to match Vault skips the Vault round trip
 * (one repo load is ~29 credentialed requests). Keyed by a hash of the user,
 * tokens and authorization version, so a rotation or a disconnect (version
 * change) is never served from this cache. Per server instance, short-lived.
 */
const VAULT_SYNC_TTL_MS = 15 * 60_000;
const vaultSynced = new Map<string, number>();

function syncKey(workosUserId: string, credentials: GitHubUserCredentialFields, version: string): string {
  return createHash("sha256")
    .update([workosUserId, credentials.userAccessToken ?? "", credentials.userRefreshToken ?? "", version].join("\0"))
    .digest("hex");
}

function markVaultSynced(workosUserId: string, credentials: GitHubUserCredentialFields, version: string): void {
  const now = Date.now();
  for (const [key, expires] of vaultSynced) if (expires <= now) vaultSynced.delete(key);
  if (vaultSynced.size >= 1000) vaultSynced.delete(vaultSynced.keys().next().value!);
  vaultSynced.set(syncKey(workosUserId, credentials, version), now + VAULT_SYNC_TTL_MS);
}

function vaultKnownInSync(workosUserId: string, credentials: GitHubUserCredentialFields, version: string): boolean {
  return (vaultSynced.get(syncKey(workosUserId, credentials, version)) ?? 0) > Date.now();
}

/** Test seam: forget which cookies were confirmed against Vault. */
export function resetGitHubVaultSyncCache(): void {
  vaultSynced.clear();
}

/**
 * The fast path stops trusting a cached token this long before expiry. It
 * must exceed GITHUB_REFRESH_LEEWAY_MS: GitHub revokes the old access token
 * on refresh, and a refresh can only happen inside that leeway — so by the
 * time any device refreshes, every other device has left the fast path and
 * re-reads Vault (picking up the rotated token).
 */
export const FAST_PATH_MIN_REMAINING_MS = 5 * 60_000;

/** Valid for a while yet: no refresh (which revokes this token) can be near. */
function cookieUsable(credentials: GitHubUserCredentialFields): boolean {
  return !credentials.userTokenExpiresAt || credentials.userTokenExpiresAt > Date.now() + FAST_PATH_MIN_REMAINING_MS;
}

/**
 * One in-flight Vault read per user: a page load fires its credentialed
 * requests in parallel, so a cold instance would otherwise read Vault once
 * per request before the first confirmation lands.
 */
const vaultReadsInFlight = new Map<string, Promise<StoredGitHubCredentialsRead>>();

function readVaultShared(workosUserId: string): Promise<StoredGitHubCredentialsRead> {
  const inFlight = vaultReadsInFlight.get(workosUserId);
  if (inFlight) return inFlight;
  const read = readStoredGitHubCredentialsResult(workosUserId).finally(() => {
    vaultReadsInFlight.delete(workosUserId);
  });
  vaultReadsInFlight.set(workosUserId, read);
  return read;
}

/**
 * Durable bindings and their revocation version remain authoritative on every
 * request. Credentials come from whichever copy is freshest among the Vault
 * record (durable, survives sign-out / new devices / lost cookies) and the
 * sealed cookie (fast cache), as long as it was issued under the current
 * authorization version — Disconnect rotates the version, so a stale copy of
 * either kind can never regain access.
 *
 * Vault is consulted only when the cookie can't answer on its own: missing,
 * from an old version, close to expiry, or not yet confirmed against Vault.
 */
export async function resolveGitHubAppSessionForUser(
  workosUserId: string | null | undefined,
): Promise<GitHubAppSessionData | undefined> {
  if (!workosUserId || !isGitHubAppConfigured() || !isAuthConfigured()) return undefined;
  const [fromCookie, binding] = await Promise.all([
    readGitHubAppSessionForUser(workosUserId),
    readGitHubInstallMetadata(workosUserId),
  ]);
  if (!binding) return undefined;
  const version = binding.authorizationVersion ?? INITIAL_GITHUB_AUTHORIZATION_VERSION;
  const current = (candidate?: { authorizationVersion?: string }) =>
    (candidate?.authorizationVersion ?? INITIAL_GITHUB_AUTHORIZATION_VERSION) === version;
  const cookieCredentials: GitHubUserCredentialFields | undefined =
    fromCookie?.userAccessToken && current(fromCookie) ? fromCookie : undefined;
  const session = (credentials?: GitHubUserCredentialFields): GitHubAppSessionData => ({
    ...binding, workosUserId,
    ...(credentials ? pickCredentials(credentials) : {}),
  });

  // Fast path: a valid cookie already confirmed against Vault.
  if (cookieCredentials && cookieUsable(cookieCredentials) &&
    vaultKnownInSync(workosUserId, cookieCredentials, version)) {
    return session(cookieCredentials);
  }

  const vault = await readVaultShared(workosUserId);
  const stored = vault.status === "found" ? vault.credentials : undefined;
  const storedCredentials: GitHubUserCredentialFields | undefined = stored && current(stored) ? stored : undefined;
  if (fromCookie && !current(fromCookie) && !storedCredentials) {
    throw new IngestError("reconnect-required", "Your GitHub connections changed. Please reconnect GitHub.");
  }
  const credentials = freshest(cookieCredentials, storedCredentials);

  if (credentials && credentials === cookieCredentials) {
    if (sameCredentials(credentials, storedCredentials)) {
      markVaultSynced(workosUserId, credentials, version);
    } else if (vault.status !== "unavailable") {
      // Heal the durable copy from the cookie — only when Vault actually
      // answered (nothing stored, or an older rotation). An unreachable Vault
      // may hold fresher tokens from another device; never write over it.
      const healed = await storeGitHubCredentials(workosUserId, { ...pickCredentials(credentials), authorizationVersion: version });
      if (healed) markVaultSynced(workosUserId, credentials, version);
    }
  } else if (credentials && credentials === storedCredentials && !sameCredentials(credentials, cookieCredentials)) {
    // Vault supplied the credentials (new device, lost cookie, rotation
    // elsewhere): cache them in this browser so its next requests skip Vault.
    try {
      await saveGitHubAppSession({ ...session(credentials), authorizationVersion: version });
      markVaultSynced(workosUserId, credentials, version);
    } catch { /* Contexts that can't set cookies still get the credentials. */ }
  }
  return session(credentials);
}

function sameCredentials(a?: GitHubUserCredentialFields, b?: GitHubUserCredentialFields): boolean {
  return Boolean(a && b && a.userAccessToken === b.userAccessToken && a.userRefreshToken === b.userRefreshToken);
}

function pickCredentials(source: GitHubUserCredentialFields): GitHubUserCredentialFields {
  return {
    userAccessToken: source.userAccessToken,
    userRefreshToken: source.userRefreshToken,
    userTokenExpiresAt: source.userTokenExpiresAt,
  };
}

/** Later expiry = later rotation; tokens without expiry never go stale. */
function freshest<T extends GitHubUserCredentialFields>(a: T | undefined, b: T | undefined): T | undefined {
  if (!a || !b) return a ?? b;
  const expiry = (c: T) => c.userTokenExpiresAt ?? Number.POSITIVE_INFINITY;
  return expiry(b) > expiry(a) ? b : a;
}
