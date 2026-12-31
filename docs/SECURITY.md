# Security operations

GitHub credentials remain in encrypted httpOnly cookies, server memory, or one encrypted WorkOS Vault object per user (user access/refresh tokens only). Repo
content is never persisted, cached server-side, or logged. Neither a shared token
nor a missing/failed Chronos login authorizes private repository access. Both repo
endpoints require explicit public visibility or a verified user connection;
anonymous commit pages rely on GitHub itself refusing anonymous reads of private
repos, so they skip the extra visibility request (COA-747).

## Dependency checks

Run `bun run audit:security`. CI checks both production and development dependencies.
Production advisories always fail. On 2026-10-17 the updated production dependency
tree has no reported advisories.

There is one temporary development exception for
[GHSA-vfj7-8cjw-p6xm](https://github.com/advisories/GHSA-vfj7-8cjw-p6xm),
`braces@3.0.3`, expiring **2026-11-17**. No patched version is published. The only
dependency path is `eslint-config-next → @next/eslint-plugin-next → fast-glob →
micromatch → braces`. It processes trusted repository lint globs, never HTTP or
GitHub input, and is excluded from production installs. The exception cannot
suppress a production finding. Update or replace that toolchain dependency before
expiry; do not broaden the exception to other packages or advisories.

`package.json` overrides `minimatch` to `^11.0.31` and `js-yaml` to `^4.3.3`.
`minimatch` 11.0.31 patches the December 2026 advisory set, including
[GHSA-p9q2-3w37-w9wr](https://github.com/advisories/GHSA-p9q2-3w37-w9wr) and
[GHSA-69rp-mmxg-f33g](https://github.com/advisories/GHSA-69rp-mmxg-f33g);
`js-yaml` 4.3.3 patches
[GHSA-2xrw-5p2q-h55j](https://github.com/advisories/GHSA-2xrw-5p2q-h55j).
The lint toolchain still declares older `minimatch` ranges (`^3` and `^10`).
Both overrides are development-only: they process trusted repository lint globs
and ESLint config, and they are excluded from production installs. Version 11 has
no callable default export, so `eslint-plugin-import`, `eslint-plugin-react` and
`eslint-plugin-jsx-a11y` rules that use `minimatch` crash with "is not a function"
when configured with glob options, such as `pathGroups` on `import/order`. None
are active today. Remove each override once the toolchain accepts the patched
version on its own.

## Deployment verification

- Restrict the optional `GITHUB_TOKEN` to public, read-only access. The application
  additionally checks visibility and rejects private results through this path.
- GitHub App permissions must be Contents: Read and Metadata: Read, with no write
  permissions. Configure both Setup and Callback URLs to `/api/github/callback`.
- Use different production/development Apps and strong, independent session keys.
  Rotate compromised provider keys and session passwords; never copy them into
  issue descriptions, logs, screenshots, or test fixtures.
- Hosting access logs, drains and tracing must redact repo URLs, query strings,
  cookies and authorization headers. Application code cannot configure the
  operator's Vercel log retention or existing external drains.
- Verify a public anonymous repo, a selected personal private repo and a selected
  organization private repo after deployment. An unselected repo and a repo the
  user cannot access must fail without returning history.

## Telemetry

The Speed Insights SDK is removed. Its URL and DOM attribution fields can reveal private
repo names and commit identifiers even when a route template is also present.
Allowlisted, bucketed graph-performance events continue through Web Analytics with
URL scrubbing. Any replacement real-user monitoring must prove that every outgoing
field excludes repo identity/content before being enabled.
Disable the Speed Insights collector in the Vercel dashboard as well, so older
open pages cannot keep submitting to it. Removing the SDK takes effect only when
the updated code is deployed and loaded.

## Connection lifecycle and operational bounds

Private requests check the active WorkOS user, authoritative installation bindings
and their revocation version, and fresh GitHub user/repo access. Installation tokens
grant read access to one repository. Disconnect rotates the durable version before
reporting success; GitHub grant revocation is attempted independently. A revoked or
old cookie cannot become valid again after reconnect. Chronos never uninstalls an
App on behalf of a user whose repository access does not establish ownership.

GitHub calls have a 12-second deadline, a 5 MiB raw-body limit and at most 32 concurrent
requests per instance. WorkOS metadata calls use a 12-second timeout with automatic
retries disabled. BFF GitHub work shares a 20-second deadline; client requests are
cancellable and bounded at 25 seconds. Only
explicit refresh-token conflicts retry automatically, up to four times with bounded
backoff; 429s and general upstream failures do not.

Fairness limits allow 120 requests/minute per signed-in user and 60 per
anonymous address (or a shared anonymous pool when a trusted address is unavailable).
Only Vercel's replaced forwarding header is trusted; arbitrary client forwarding
headers never select a new bucket on other hosts. Buckets retain salted hashes and
counts for one minute, cap at 10,000 entries, and are never logged or persisted.
Connection-management and Agent requests use separate 30/minute buckets. With Upstash
configured these limits are enforced server-side across every instance (sliding window,
`chronos:rl:*`); without it they are per-instance only and production logs a one-time
warning. A failing Upstash call is logged (error name only, never the identity) and
fails the request; the status depends on the route. A call that passes the client's
5-second timeout is the exception: it is logged and the request is allowed, because
these are fairness limits, not access control. A slow Upstash therefore delays requests
and lifts the limit until it recovers.
Configure **Vercel Firewall rate limits** for `/api/repo*` and `/api/github/*` before
large-scale exposure: process-local limits (Upstash unset) cannot enforce a deployment-wide quota.
On 2026-10-18 the project's read-only Firewall API inspection returned no active
or draft custom configuration. A starting rollout policy is 300 repo requests and
60 connection requests per address per minute, initially observed in log mode and
then enforced after checking shared-address traffic. Keep GitHub callbacks usable
and return HTTP 429 for APIs rather than an interactive browser challenge. These
are proposed operator settings, not globally enforced application limits.

Refresh coordination and installation-token reuse remain ephemeral in process memory
when Upstash is unset. Optional **Upstash Redis** (`UPSTASH_REDIS_REST_*`) is used for
deployment-wide request fairness, GitHub refresh locks, agent spend ledgers
(**$5/user/mo** policy — see [AI.md](AI.md)), and outbound idempotency — never for
durable repo content. Keys are prefixed `chronos:`; a shared Redis (e.g. with Organic)
is acceptable only under that prefix. Values hold counts, locks, spend totals, and
opaque idempotency markers only. Repo caching ADR 006 remains open; none of its
proposed repo-content caching is implemented.

The CSP uses a fresh request nonce with strict script execution, forbids framing,
objects and unsafe base URLs, and permits inline styles only for graph geometry.
This requires dynamic HTML rendering. The service worker continues to exclude repo
pages and API responses from its cache.
