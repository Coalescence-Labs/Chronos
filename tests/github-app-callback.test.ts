import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import * as realGitHubApp from "@/lib/github-app";
import type { GitHubAppSessionData } from "@/lib/github-app/types";
import { GITHUB_COOKIE_POSTURE } from "@/lib/github-app/config";
import { readGitHubConnectState, sealGitHubConnectState } from "@/lib/github-app/user-auth";

const personal: GitHubAppSessionData = {
  installationId: 100, accountLogin: "ada", accountType: "User", workosUserId: "user_test",
  connectedAt: "2026-10-01T00:00:00.000Z", permissions: "contents:read,metadata:read",
};
let activeUser = "user_test";
let accessibleIds = [200, 100];
let accountLogin = "acme";
let accountType: "User" | "Organization" = "Organization";
let authorizationVersion = "initial";
let savedBinding = false;
const jar = new Map<string, string>();
const writes: GitHubAppSessionData[] = [];
const saves: GitHubAppSessionData[] = [];
const originalFetch = globalThis.fetch;
const env = {
  WORKOS_CLIENT_ID: "client_test", WORKOS_API_KEY: "sk_test", WORKOS_COOKIE_PASSWORD: "x".repeat(32),
  NEXT_PUBLIC_WORKOS_REDIRECT_URI: "http://localhost:3005/callback",
  GITHUB_SESSION_PASSWORD: "x".repeat(32), GITHUB_APP_CLIENT_ID: "Iv1.test", GITHUB_APP_CLIENT_SECRET: "test-secret",
};
const previous: Record<string, string | undefined> = {};

mock.module("next/headers", () => ({ cookies: async () => ({
  get: (key: string) => jar.has(key) ? { value: jar.get(key)! } : undefined,
  set: (key: string, value: string) => { jar.set(key, value); },
  delete: (key: string) => { jar.delete(key); },
}) }));
mock.module("@workos-inc/authkit-nextjs", () => ({ withAuth: async () => ({ user: { id: activeUser } }) }));
mock.module("@/lib/github-app/metadata-client", () => ({
  githubMetadataClient: () => ({ userManagement: { getUser: async () => ({ metadata: {
    chronosGhVersion: authorizationVersion,
    ...(savedBinding ? { chronosGhInstall_100: JSON.stringify(["ada", "User", "2026-10-01T00:00:00.000Z", "contents:read,metadata:read", authorizationVersion]) } : {}),
  } }) } }),
}));
mock.module("@/lib/github-app", () => ({
  ...realGitHubApp,
  isGitHubAppConfigured: () => true,
  peekGitHubInstallBinding: async () => personal,
  fetchInstallationAccount: async (id: number) => ({ installationId: id, accountLogin, accountType }),
  writeGitHubInstallMetadata: async (_id: string, data: GitHubAppSessionData) => { writes.push(data); },
  saveGitHubAppSession: async (data: GitHubAppSessionData) => { saves.push(data); },
}));

beforeEach(() => {
  for (const [key, value] of Object.entries(env)) { previous[key] = process.env[key]; process.env[key] = value; }
  globalThis.fetch = (async (input) => String(input).startsWith("https://github.com/login/oauth/access_token")
    ? Response.json({ access_token: "ghu_test_user", refresh_token: "ghr_test_refresh", expires_in: 28800 })
    : Response.json({ installations: accessibleIds.map((id) => ({ id })) })) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  jar.clear(); writes.length = 0; saves.length = 0;
  delete process.env.GITHUB_APP_SLUG;
  activeUser = "user_test"; accessibleIds = [200, 100]; accountLogin = "acme"; accountType = "Organization"; authorizationVersion = "initial"; savedBinding = false;
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

async function startInstall(installationId = 200, workosUserId = "user_test") {
  jar.set(GITHUB_COOKIE_POSTURE.stateCookieName, await sealGitHubConnectState({
    state: "install-state", workosUserId, stage: "install", redirectUri: "https://chronos.test/api/github/callback",
  }));
  const { GET } = await import("@/app/api/github/callback/route");
  return GET(new Request(`https://chronos.test/api/github/callback?installation_id=${installationId}&state=install-state`));
}

describe("verified organization connect callback", () => {
  test("verifies the GitHub user before saving, then keeps the personal installation", async () => {
    const install = await startInstall();
    const authorize = new URL(install.headers.get("location")!);
    expect(authorize.pathname).toBe("/login/oauth/authorize");
    expect(writes).toEqual([]);
    const pending = await readGitHubConnectState(jar.get(GITHUB_COOKIE_POSTURE.stateCookieName));
    expect(pending.workosUserId).toBe("user_test");
    expect(pending.installationId).toBe(200);
    expect(pending.codeVerifier).toHaveLength(43);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    const { GET } = await import("@/app/api/github/callback/route");
    const result = await GET(new Request(`https://chronos.test/api/github/callback?code=test-code&state=${pending.state}`));
    expect(new URL(result.headers.get("location")!).searchParams.get("github")).toBe("connected");
    expect(writes[0]?.accountLogin).toBe("acme");
    expect(writes[0]?.additionalInstallations).toBeUndefined();
    expect(saves[0]?.additionalInstallations?.[0]?.installationId).toBe(100);
    expect(saves[0]?.userAccessToken).toBe("ghu_test_user");
    expect(jar.has(GITHUB_COOKIE_POSTURE.stateCookieName)).toBe(false);
  });

  test("a forged installation id cannot create a connection", async () => {
    await startInstall(999);
    const pending = await readGitHubConnectState(jar.get(GITHUB_COOKIE_POSTURE.stateCookieName));
    const { GET } = await import("@/app/api/github/callback/route");
    const result = await GET(new Request(`https://chronos.test/api/github/callback?code=test-code&state=${pending.state}`));
    expect(new URL(result.headers.get("location")!).searchParams.get("github")).toBe("access-denied");
    expect(writes).toEqual([]);
    expect(saves).toEqual([]);
  });

  test("a stale saved account does not block a verified new connection or erase its binding", async () => {
    accessibleIds = [200];
    await startInstall();
    const pending = await readGitHubConnectState(jar.get(GITHUB_COOKIE_POSTURE.stateCookieName));
    const { GET } = await import("@/app/api/github/callback/route");
    const result = await GET(new Request(`https://chronos.test/api/github/callback?code=test-code&state=${pending.state}`));
    expect(new URL(result.headers.get("location")!).searchParams.get("github")).toBe("connected");
    expect(writes[0]?.installationId).toBe(200);
    expect(saves[0]?.additionalInstallations?.[0]?.installationId).toBe(100);
    expect(saves[0]?.userAccessToken).toBe("ghu_test_user");
  });

  test("reinstalling on the same account replaces its obsolete installation in the cookie", async () => {
    accessibleIds = [200]; accountLogin = "ADA"; accountType = "User";
    await startInstall();
    const pending = await readGitHubConnectState(jar.get(GITHUB_COOKIE_POSTURE.stateCookieName));
    const { GET } = await import("@/app/api/github/callback/route");
    const result = await GET(new Request(`https://chronos.test/api/github/callback?code=test-code&state=${pending.state}`));
    expect(new URL(result.headers.get("location")!).searchParams.get("github")).toBe("connected");
    expect(saves[0]?.installationId).toBe(200);
    expect(saves[0]?.additionalInstallations).toBeUndefined();
  });

  test("an installation-list outage does not save new bindings or credentials", async () => {
    await startInstall();
    const pending = await readGitHubConnectState(jar.get(GITHUB_COOKIE_POSTURE.stateCookieName));
    globalThis.fetch = (async (input) => String(input).startsWith("https://github.com/login/oauth/access_token")
      ? Response.json({ access_token: "ghu_test_user", expires_in: 28800 })
      : Response.json({}, { status: 503 })) as typeof fetch;
    const { GET } = await import("@/app/api/github/callback/route");
    const result = await GET(new Request(`https://chronos.test/api/github/callback?code=test-code&state=${pending.state}`));
    expect(new URL(result.headers.get("location")!).searchParams.get("github")).toBe("error");
    expect(writes).toEqual([]); expect(saves).toEqual([]);
  });

  test("a callback started before disconnect cannot restore a connection", async () => {
    await startInstall();
    const pending = await readGitHubConnectState(jar.get(GITHUB_COOKIE_POSTURE.stateCookieName));
    authorizationVersion = "revoked-version";
    const { GET } = await import("@/app/api/github/callback/route");
    await GET(new Request(`https://chronos.test/api/github/callback?code=test-code&state=${pending.state}`));
    expect(writes).toEqual([]); expect(saves).toEqual([]);
  });

  test("an invalid callback cannot erase another pending flow", async () => {
    await startInstall();
    const sealed = jar.get(GITHUB_COOKIE_POSTURE.stateCookieName);
    const { GET } = await import("@/app/api/github/callback/route");
    await GET(new Request("https://chronos.test/api/github/callback?state=forged"));
    expect(jar.get(GITHUB_COOKIE_POSTURE.stateCookieName)).toBe(sealed);
  });

  test("switching Chronos accounts invalidates pending connect state", async () => {
    const result = await startInstall(200, "user_other");
    expect(new URL(result.headers.get("location")!).searchParams.get("github")).toBe("error");
    expect(writes).toEqual([]);
  });

  test("an organization approval request preserves the existing connection", async () => {
    jar.set(GITHUB_COOKIE_POSTURE.stateCookieName, await sealGitHubConnectState({
      state: "request-state", workosUserId: "user_test", stage: "install", redirectUri: "https://chronos.test/api/github/callback",
    }));
    const { GET } = await import("@/app/api/github/callback/route");
    const result = await GET(new Request("https://chronos.test/api/github/callback?setup_action=request&state=request-state"));
    expect(new URL(result.headers.get("location")!).searchParams.get("github")).toBe("pending");
    expect(writes).toEqual([]);
    expect(saves).toEqual([]);
  });

  test("reconnect with a saved installation skips the install page and returns to the repo", async () => {
    savedBinding = true;
    const { GET: connect } = await import("@/app/api/github/connect/route");
    const start = await connect(new Request("https://chronos.test/api/github/connect?reconnect=1&returnTo=%2Frepo%2Facme%2Fwidgets"));
    const authorize = new URL(start.headers.get("location")!);
    expect(authorize.origin + authorize.pathname).toBe("https://github.com/login/oauth/authorize");
    const pending = await readGitHubConnectState(jar.get(GITHUB_COOKIE_POSTURE.stateCookieName));
    expect(pending.stage).toBe("authorize");
    expect(pending.installationId).toBe(100);
    expect(pending.returnTo).toBe("/repo/acme/widgets");
    expect(pending.reconnect).toBe(true); // arms the one-time install fallback

    const { GET } = await import("@/app/api/github/callback/route");
    const result = await GET(new Request(`https://chronos.test/api/github/callback?code=test-code&state=${pending.state}`));
    expect(new URL(result.headers.get("location")!).pathname).toBe("/repo/acme/widgets");
    expect(saves[0]?.userAccessToken).toBe("ghu_test_user");
  });

  test("reconnect without a saved installation falls back to the install page; returnTo can't leave the origin", async () => {
    process.env.GITHUB_APP_SLUG = "chronos-test";
    try {
      const { GET: connect } = await import("@/app/api/github/connect/route");
      const start = await connect(new Request("https://chronos.test/api/github/connect?reconnect=1&returnTo=%2F%2Fevil.test"));
      expect(new URL(start.headers.get("location")!).pathname).toBe("/apps/chronos-test/installations/new");
      const pending = await readGitHubConnectState(jar.get(GITHUB_COOKIE_POSTURE.stateCookieName));
      expect(pending.stage).toBe("install");
      expect(pending.returnTo).toBeUndefined();
    } finally { delete process.env.GITHUB_APP_SLUG; }
  });

  test("reconnect against a removed or inaccessible installation falls back to the install page once", async () => {
    process.env.GITHUB_APP_SLUG = "chronos-test";
    accessibleIds = [300]; // the saved installation 100 is gone for this user
    jar.set(GITHUB_COOKIE_POSTURE.stateCookieName, await sealGitHubConnectState({
      state: "reconnect-state", workosUserId: "user_test", stage: "authorize", installationId: 100,
      redirectUri: "https://chronos.test/api/github/callback", codeVerifier: "v".repeat(43),
      authorizationVersion: "initial", reconnect: true, returnTo: "/repo/acme/widgets",
    }));
    const { GET } = await import("@/app/api/github/callback/route");
    const result = await GET(new Request("https://chronos.test/api/github/callback?code=test-code&state=reconnect-state"));
    const location = new URL(result.headers.get("location")!);
    expect(location.origin + location.pathname).toBe("https://github.com/apps/chronos-test/installations/new");
    const restarted = await readGitHubConnectState(jar.get(GITHUB_COOKIE_POSTURE.stateCookieName));
    expect(restarted.stage).toBe("install");
    expect(location.searchParams.get("state")).toBe(restarted.state!);
    expect(restarted.reconnect).toBeUndefined(); // can't loop back into this fallback
    expect(restarted.returnTo).toBe("/repo/acme/widgets");
    expect(writes).toEqual([]);
    expect(saves).toEqual([]);
  });

  test("an inaccessible installation outside a reconnect still fails as access-denied", async () => {
    accessibleIds = [300];
    jar.set(GITHUB_COOKIE_POSTURE.stateCookieName, await sealGitHubConnectState({
      state: "authorize-state", workosUserId: "user_test", stage: "authorize", installationId: 100,
      redirectUri: "https://chronos.test/api/github/callback", codeVerifier: "v".repeat(43), authorizationVersion: "initial",
    }));
    const { GET } = await import("@/app/api/github/callback/route");
    const result = await GET(new Request("https://chronos.test/api/github/callback?code=test-code&state=authorize-state"));
    expect(new URL(result.headers.get("location")!).searchParams.get("github")).toBe("access-denied");
  });

  test("a reconnect that fails for another reason (GitHub down) doesn't bounce to install", async () => {
    process.env.GITHUB_APP_SLUG = "chronos-test";
    globalThis.fetch = (async (input) => String(input).startsWith("https://github.com/login/oauth/access_token")
      ? Response.json({ access_token: "ghu_test_user", refresh_token: "ghr_test_refresh", expires_in: 28800 })
      : new Response("down", { status: 502 })) as typeof fetch;
    jar.set(GITHUB_COOKIE_POSTURE.stateCookieName, await sealGitHubConnectState({
      state: "reconnect-state", workosUserId: "user_test", stage: "authorize", installationId: 100,
      redirectUri: "https://chronos.test/api/github/callback", codeVerifier: "v".repeat(43),
      authorizationVersion: "initial", reconnect: true,
    }));
    const { GET } = await import("@/app/api/github/callback/route");
    const result = await GET(new Request("https://chronos.test/api/github/callback?code=test-code&state=reconnect-state"));
    const location = new URL(result.headers.get("location")!);
    expect(location.pathname).toBe("/account");
    expect(location.searchParams.get("github")).not.toBe("connected");
  });
});
