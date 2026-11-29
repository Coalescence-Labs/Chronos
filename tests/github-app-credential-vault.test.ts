import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import * as realConfig from "@/lib/github-app/config";
import * as realSession from "@/lib/github-app/session";
import * as realUserAuth from "@/lib/github-app/user-auth";
import { githubInstallMetadataFromSession } from "@/lib/github-app/workos-metadata";
import { IngestError } from "@/lib/ingest/errors";
import type { GitHubAppSessionData } from "@/lib/github-app/types";

/**
 * COA-747: the GitHub connection must survive losing the gh-session cookie
 * (sign-out, 7-day expiry, new device, a rotated refresh token whose
 * response never reached the browser). WorkOS Vault holds the durable copy.
 */

const USER = "user_vault";
const binding: GitHubAppSessionData = {
  installationId: 100, accountLogin: "ada", accountType: "User", workosUserId: USER,
  connectedAt: "2026-10-01T00:00:00.000Z", permissions: "contents:read,metadata:read",
};

let metadata: Record<string, string> = {};
let cookie: GitHubAppSessionData | undefined;
let savedCookies: GitHubAppSessionData[] = [];
let vault: Map<string, { id: string; value: string }>;
let vaultDown = false;
let refreshImpl: (token: string) => Promise<realUserAuth.GitHubUserCredentials>;
let refreshCalls: string[] = [];

const env = {
  WORKOS_CLIENT_ID: "client_test", WORKOS_API_KEY: "sk_test", WORKOS_COOKIE_PASSWORD: "x".repeat(32),
  NEXT_PUBLIC_WORKOS_REDIRECT_URI: "http://localhost:3005/callback",
};
const previous: Record<string, string | undefined> = {};

function notFound(): Error {
  return Object.assign(new Error("not found"), { status: 404 });
}

mock.module("@/lib/github-app/config", () => ({ ...realConfig, isGitHubAppConfigured: () => true }));
mock.module("@/lib/github-app/session", () => ({
  ...realSession,
  readGitHubAppSessionForUser: async (id: string) => (cookie?.workosUserId === id ? cookie : undefined),
  saveGitHubAppSession: async (data: GitHubAppSessionData) => { savedCookies.push(data); cookie = data; },
  destroyGitHubAppSession: async () => { cookie = undefined; },
}));
mock.module("@/lib/github-app/user-auth", () => ({
  ...realUserAuth,
  refreshGitHubUserToken: (token: string) => { refreshCalls.push(token); return refreshImpl(token); },
  revokeGitHubUserGrant: async () => {},
}));
mock.module("@workos-inc/authkit-nextjs", () => ({ withAuth: async () => ({ user: { id: USER } }) }));
mock.module("@/lib/github-app/metadata-client", () => ({
  githubMetadataClient: () => ({
    userManagement: {
      getUser: async () => ({ metadata: { ...metadata } }),
      updateUser: async (data: { metadata: Record<string, string | null> }) => {
        for (const [key, value] of Object.entries(data.metadata)) {
          if (value === null) delete metadata[key]; else metadata[key] = value;
        }
        return { metadata: { ...metadata } };
      },
    },
    vault: {
      readObjectByName: async (name: string) => {
        vaultReads++;
        if (failNextReads > 0) { failNextReads--; throw Object.assign(new Error("timeout"), { status: 504 }); }
        if (vaultDown) throw Object.assign(new Error("down"), { status: 503 });
        const found = vault.get(name);
        if (!found) throw notFound();
        return { ...found };
      },
      createObject: async ({ name, value }: { name: string; value: string }) => {
        if (vaultDown) throw Object.assign(new Error("down"), { status: 503 });
        if (vault.has(name)) throw Object.assign(new Error("exists"), { status: 409 });
        vault.set(name, { id: `obj_${name}`, value });
        return { id: `obj_${name}` };
      },
      updateObject: async ({ id, value }: { id: string; value: string }) => {
        for (const [name, entry] of vault) if (entry.id === id) vault.set(name, { id, value });
        return {};
      },
      deleteObject: async ({ id }: { id: string }) => {
        for (const [name, entry] of vault) if (entry.id === id) vault.delete(name);
      },
    },
  }),
}));

const stored = () => {
  const entry = vault.get(`chronos-gh-user-${USER}`);
  return entry ? JSON.parse(entry.value) as Record<string, unknown> : undefined;
};

let vaultReads = 0;
/** Fail just the next N reads (a transient blip), while writes still land. */
let failNextReads = 0;

beforeEach(async () => {
  (await import("@/lib/github-app/resolve-session") as { resetGitHubVaultSyncCache?: () => void }).resetGitHubVaultSyncCache?.();
  vaultReads = 0;
  failNextReads = 0;
  for (const [key, value] of Object.entries(env)) { previous[key] = process.env[key]; process.env[key] = value; }
  metadata = { ...githubInstallMetadataFromSession(binding) };
  cookie = undefined;
  savedCookies = [];
  vault = new Map();
  vaultDown = false;
  refreshCalls = [];
  refreshImpl = async () => { throw new Error("unexpected refresh"); };
});
afterEach(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

describe("durable GitHub credentials (WorkOS Vault)", () => {
  test("after sign-out (no cookie) the connection resolves from Vault", async () => {
    const { storeGitHubCredentials } = await import("@/lib/github-app/credential-store");
    await storeGitHubCredentials(USER, {
      userAccessToken: "ghu_durable", userRefreshToken: "ghr_durable",
      userTokenExpiresAt: Date.now() + 3_600_000, authorizationVersion: "initial",
    });
    const { resolveGitHubAppSessionForUser } = await import("@/lib/github-app/resolve-session");
    const session = await resolveGitHubAppSessionForUser(USER);
    expect(session?.userAccessToken).toBe("ghu_durable");
    expect(session?.installationId).toBe(100);
  });

  test("an existing cookie-only connection is copied into Vault on first use", async () => {
    cookie = { ...binding, userAccessToken: "ghu_cookie", userRefreshToken: "ghr_cookie", userTokenExpiresAt: Date.now() + 3_600_000 };
    const { resolveGitHubAppSessionForUser } = await import("@/lib/github-app/resolve-session");
    expect((await resolveGitHubAppSessionForUser(USER))?.userAccessToken).toBe("ghu_cookie");
    expect(stored()?.userRefreshToken).toBe("ghr_cookie");
  });

  test("credentials issued before a disconnect (old version) are never used", async () => {
    const { storeGitHubCredentials } = await import("@/lib/github-app/credential-store");
    await storeGitHubCredentials(USER, { userAccessToken: "ghu_old", authorizationVersion: "initial" });
    metadata = { ...githubInstallMetadataFromSession({ ...binding, authorizationVersion: "v2" }), chronosGhVersion: "v2" };
    const { resolveGitHubAppSessionForUser } = await import("@/lib/github-app/resolve-session");
    const session = await resolveGitHubAppSessionForUser(USER);
    expect(session?.installationId).toBe(100);
    expect(session?.userAccessToken).toBeUndefined();
  });

  test("a refresh persists the rotated tokens to Vault before the cookie", async () => {
    refreshImpl = async () => ({ userAccessToken: "ghu_new", userRefreshToken: "ghr_new", userTokenExpiresAt: Date.now() + 28_800_000 });
    const { activeGitHubUserToken } = await import("@/lib/github-app/token");
    const token = await activeGitHubUserToken({
      ...binding, userAccessToken: "ghu_expired", userRefreshToken: "ghr_rotate_me", userTokenExpiresAt: Date.now() - 1,
    });
    expect(token).toBe("ghu_new");
    expect(stored()?.userRefreshToken).toBe("ghr_new");
    expect(savedCookies.at(-1)?.userRefreshToken).toBe("ghr_new");
  });

  test("a refresh token already rotated elsewhere adopts the successor from Vault", async () => {
    const { storeGitHubCredentials } = await import("@/lib/github-app/credential-store");
    await storeGitHubCredentials(USER, {
      userAccessToken: "ghu_successor", userRefreshToken: "ghr_successor",
      userTokenExpiresAt: Date.now() + 28_800_000, authorizationVersion: "initial",
    });
    refreshImpl = async () => {
      throw new IngestError("auth-refreshing", "GitHub authorization needs to be refreshed.", 1);
    };
    const { activeGitHubUserToken } = await import("@/lib/github-app/token");
    const token = await activeGitHubUserToken({
      ...binding, userAccessToken: "ghu_expired", userRefreshToken: "ghr_consumed", userTokenExpiresAt: Date.now() - 1,
    });
    expect(token).toBe("ghu_successor");
    expect(savedCookies.at(-1)?.userAccessToken).toBe("ghu_successor");
  });

  test("Vault being unavailable degrades to the cookie instead of failing", async () => {
    vaultDown = true;
    cookie = { ...binding, userAccessToken: "ghu_cookie", userRefreshToken: "ghr_cookie", userTokenExpiresAt: Date.now() + 3_600_000 };
    const { resolveGitHubAppSessionForUser } = await import("@/lib/github-app/resolve-session");
    expect((await resolveGitHubAppSessionForUser(USER))?.userAccessToken).toBe("ghu_cookie");
  });

  test("disconnect deletes the durable credentials, even without a cookie", async () => {
    const { storeGitHubCredentials } = await import("@/lib/github-app/credential-store");
    await storeGitHubCredentials(USER, {
      userAccessToken: "ghu_durable", userRefreshToken: "ghr_durable",
      userTokenExpiresAt: Date.now() + 3_600_000, authorizationVersion: "initial",
    });
    const { disconnectGitHubForUser } = await import("@/lib/github-app/disconnect");
    const result = await disconnectGitHubForUser(USER);
    expect(result.ok).toBe(true);
    expect(stored()).toBeUndefined();
  });

  test("public repos outside the user's installations read with the user's own token", async () => {
    cookie = { ...binding, userAccessToken: "ghu_user", userRefreshToken: "ghr_user", userTokenExpiresAt: Date.now() + 3_600_000 };
    const realFetch = globalThis.fetch;
    let isPrivate = false;
    const authHeaders: (string | null)[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      authHeaders.push(new Headers(init?.headers).get("authorization"));
      expect(new URL(input.toString()).pathname).toBe("/repos/octocat/hello");
      return Response.json({ default_branch: "main", private: isPrivate });
    }) as typeof fetch;
    const previousPool = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    try {
      const { resolveGitHubRequestAuth } = await import("@/lib/github-app/token");
      const publicAuth = await resolveGitHubRequestAuth(USER, { owner: "octocat", repo: "hello" });
      expect(publicAuth.accessToken).toBe("ghu_user");
      expect(publicAuth.privateAccessVerified).toBe(false);
      expect(authHeaders).toEqual(["Bearer ghu_user"]);

      isPrivate = true;
      const privateAuth = await resolveGitHubRequestAuth(USER, { owner: "octocat", repo: "hello" });
      expect(privateAuth.accessToken).toBeUndefined();
      expect(privateAuth.privateAccessVerified).toBe(false);
    } finally {
      globalThis.fetch = realFetch;
      if (previousPool === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = previousPool;
    }
  });

  test("a saved installation without usable credentials flags a reconnect instead of silently going anonymous", async () => {
    const { resolveGitHubRequestAuth } = await import("@/lib/github-app/token");
    const auth = await resolveGitHubRequestAuth(USER, { owner: "octocat", repo: "hello" });
    expect(auth.reconnectRequired).toBe(true);
    expect(auth.privateAccessVerified).toBe(false);
  });

  test("an unreachable Vault is never overwritten by the cookie (fix: stale heal)", async () => {
    // Vault holds a newer rotation from another device; this browser's cookie
    // still has the older, already-consumed refresh token.
    const { storeGitHubCredentials } = await import("@/lib/github-app/credential-store");
    await storeGitHubCredentials(USER, {
      userAccessToken: "ghu_device_b", userRefreshToken: "ghr_device_b",
      userTokenExpiresAt: Date.now() + 28_800_000, authorizationVersion: "initial",
    });
    cookie = { ...binding, userAccessToken: "ghu_device_a", userRefreshToken: "ghr_consumed", userTokenExpiresAt: Date.now() + 3_600_000 };
    // The resolve's read times out, but a write right after would succeed.
    failNextReads = 1;
    const { resolveGitHubAppSessionForUser } = await import("@/lib/github-app/resolve-session");
    expect((await resolveGitHubAppSessionForUser(USER))?.userAccessToken).toBe("ghu_device_a");
    expect(stored()?.userRefreshToken).toBe("ghr_device_b"); // untouched
  });

  test("a valid cookie confirmed against Vault skips Vault on later requests (fix: per-request reads)", async () => {
    cookie = { ...binding, userAccessToken: "ghu_cookie", userRefreshToken: "ghr_cookie", userTokenExpiresAt: Date.now() + 3_600_000 };
    const { resolveGitHubAppSessionForUser } = await import("@/lib/github-app/resolve-session");
    await resolveGitHubAppSessionForUser(USER); // seeds Vault (first use) and confirms
    const afterFirst = vaultReads;
    for (let i = 0; i < 28; i++) {
      expect((await resolveGitHubAppSessionForUser(USER))?.userAccessToken).toBe("ghu_cookie");
    }
    expect(vaultReads).toBe(afterFirst);
    // A cookie close to expiry consults Vault again (a newer rotation may exist).
    cookie = { ...cookie, userTokenExpiresAt: Date.now() + 60_000 };
    await resolveGitHubAppSessionForUser(USER);
    expect(vaultReads).toBeGreaterThan(afterFirst);
  });

  test("credentials supplied by Vault are cached in the cookie", async () => {
    const { storeGitHubCredentials } = await import("@/lib/github-app/credential-store");
    await storeGitHubCredentials(USER, {
      userAccessToken: "ghu_durable", userRefreshToken: "ghr_durable",
      userTokenExpiresAt: Date.now() + 3_600_000, authorizationVersion: "initial",
    });
    const { resolveGitHubAppSessionForUser } = await import("@/lib/github-app/resolve-session");
    await resolveGitHubAppSessionForUser(USER);
    expect(savedCookies.at(-1)?.userAccessToken).toBe("ghu_durable");
    expect(savedCookies.at(-1)?.installationId).toBe(100);
  });

  test("a dead refresh token still reads public repos from the pool and flags reconnect (fix: auth-refreshing)", async () => {
    cookie = { ...binding, userAccessToken: "ghu_expired", userRefreshToken: "ghr_dead", userTokenExpiresAt: Date.now() - 1 };
    refreshImpl = async () => {
      throw new IngestError("auth-refreshing", "GitHub authorization needs to be refreshed.", 1);
    };
    const previousPool = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "ghp_pool";
    try {
      const { resolveGitHubRequestAuth } = await import("@/lib/github-app/token");
      const auth = await resolveGitHubRequestAuth(USER, { owner: "facebook", repo: "react" });
      expect(auth.accessToken).toBe("ghp_pool");
      expect(auth.reconnectRequired).toBe(true);
      expect(auth.privateAccessVerified).toBe(false);
    } finally {
      if (previousPool === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = previousPool;
    }
  });

  test("the fast path ends before any refresh can revoke the cached token", async () => {
    // GitHub revokes the previous access token on refresh, and refreshes only
    // happen inside GITHUB_REFRESH_LEEWAY_MS. The fast path must stop earlier.
    const { FAST_PATH_MIN_REMAINING_MS } = await import("@/lib/github-app/resolve-session");
    const { GITHUB_REFRESH_LEEWAY_MS } = await import("@/lib/github-app/coordination");
    expect(FAST_PATH_MIN_REMAINING_MS).toBeGreaterThan(GITHUB_REFRESH_LEEWAY_MS);

    // Device B refreshed (Vault holds the successor); device A's cookie, now
    // inside the window, re-reads Vault and adopts the successor.
    cookie = { ...binding, userAccessToken: "ghu_shared", userRefreshToken: "ghr_shared", userTokenExpiresAt: Date.now() + 3_600_000 };
    const { resolveGitHubAppSessionForUser } = await import("@/lib/github-app/resolve-session");
    await resolveGitHubAppSessionForUser(USER); // confirmed in sync
    const { storeGitHubCredentials } = await import("@/lib/github-app/credential-store");
    await storeGitHubCredentials(USER, {
      userAccessToken: "ghu_successor", userRefreshToken: "ghr_successor",
      userTokenExpiresAt: Date.now() + 28_800_000, authorizationVersion: "initial",
    });
    cookie = { ...cookie, userTokenExpiresAt: Date.now() + GITHUB_REFRESH_LEEWAY_MS };
    expect((await resolveGitHubAppSessionForUser(USER))?.userAccessToken).toBe("ghu_successor");
  });

  test("a page load's parallel requests share one Vault read on a cold instance", async () => {
    cookie = { ...binding, userAccessToken: "ghu_cookie", userRefreshToken: "ghr_cookie", userTokenExpiresAt: Date.now() + 3_600_000 };
    const { storeGitHubCredentials } = await import("@/lib/github-app/credential-store");
    await storeGitHubCredentials(USER, { ...cookie, authorizationVersion: "initial" });
    vaultReads = 0;
    const { resolveGitHubAppSessionForUser } = await import("@/lib/github-app/resolve-session");
    const sessions = await Promise.all(Array.from({ length: 29 }, () => resolveGitHubAppSessionForUser(USER)));
    expect(sessions.every((session) => session?.userAccessToken === "ghu_cookie")).toBe(true);
    expect(vaultReads).toBe(1);
  });
});
