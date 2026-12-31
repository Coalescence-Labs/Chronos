# Chronos

**See your git history at a glance.** Chronos is a hosted, read-only git branch-graph visualizer. Paste a public GitHub repo URL and see who branched from where, what merged, and what is still open — on laptop or phone, with no install.

**Live app:** [chronos.coalescencelabs.app](https://chronos.coalescencelabs.app)  
**Demo** (synthetic history, nothing fetched): [chronos.coalescencelabs.app/demo](https://chronos.coalescencelabs.app/demo)

> Status: public beta. The graph, public-repo paste, optional accounts, GitHub App connect, and opt-in Graph Q&A are live. GitHub is the only forge. Chronos visualizes history; it does not commit, rebase, or host repos.

---

## Why Chronos

Most git history tools force a trade-off: either they are powerful but overwhelming, or they are pretty but shallow. Chronos aims for the third corner:

> **High information density, low cognitive load.**

Inspired by the best parts of Bitbucket's branch graph — and willing to fix the parts that are cramped, slow, or ambiguous — Chronos lets you *glance* at a repo and grok its shape: branches, merges, divergence, stale work, active work.

## What it does today

- **Paste a public GitHub URL** — no account required. History is fetched only after you submit.
- **Try the demo** — a synthetic repo with no network and no rate limits.
- **Works on phone and laptop** — installable PWA, first-class on both.
- **Inspect without leaving the graph** — select a commit, trace a branch, search history, follow refs to GitHub.
- **Optional account** — email, GitHub, or Google via WorkOS. Sign-in is identity only.
- **Optional GitHub App connect** — after sign-in, install the Chronos GitHub App (Contents: Read + Metadata: Read) to view private repos you choose and to use your own GitHub rate-limit budget.
- **Optional Graph Q&A (beta)** — ask questions about history already loaded in the browser. Off until you sign in and turn it on. Public repos only for now.
- **Privacy-first** — repo history is proxied to draw the graph, then discarded. Chronos does not store or log repo content. Details: [PRIVACY.md](PRIVACY.md) and [docs/PRIVACY.md](docs/PRIVACY.md).
- **Free and open source** — Apache 2.0. Use the hosted instance, or self-host.

## What it does not do yet

- Forges other than GitHub
- File contents, diffs, blame, or a full git client
- A GitHub repo picker — paste the URL after you connect
- Unbounded history — loads are capped so a giant repo cannot hang the view

## Architecture at a glance

Chronos is **web-first**, with a native companion planned later:

| Tier | What | Status |
|------|------|--------|
| **Core** | Hosted Next.js web app on Vercel — public-URL viewing, optional accounts, GitHub App connect, responsive PWA | Public beta |
| **Companion** | A [`zero-native`](https://github.com/vercel-labs/zero-native) desktop shell that reuses the same web UI for a privacy-max **local mode** (reads `.git` directly, nothing uploaded) | Phase 2, additive |

Ingestion is a server-side proxy to the GitHub API so tokens never reach browser JavaScript. Repo data transits the server only to draw the graph. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full picture, including open decisions.

## Documentation

| Doc | Purpose |
|-----|---------|
| [AGENTS.md](AGENTS.md) | Operating manual for AI agents and contributors working in this repo |
| [PRIVACY.md](PRIVACY.md) | Plain-language privacy overview |
| [docs/PRODUCT.md](docs/PRODUCT.md) | Product vision and the "high info / low cognitive load" philosophy |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Technical architecture + open decisions |
| [docs/DESIGN.md](docs/DESIGN.md) | Visual language, responsiveness, and the polish bar |
| [docs/PRIVACY.md](docs/PRIVACY.md) | Security, privacy, and the AI beta rules |
| [docs/AI.md](docs/AI.md) | Chronos Agent infra — decided vs open |
| [docs/AUTH.md](docs/AUTH.md) | WorkOS AuthKit accounts, session posture, GitHub App connect |

## Tech stack

- **Runtime / package manager:** [Bun](https://bun.sh) (not npm/yarn/node)
- **Web app:** Next.js (React) — hosted on Vercel
- **Native companion (phase 2):** `zero-native` (Zig native shell + the same web UI)
- **AI (optional):** Graph Q&A beta via Vercel AI Gateway — see [docs/AI.md](docs/AI.md)

## Getting started

Requires [Bun](https://bun.sh) ≥ 1.3.

```bash
bun install
cp .env.example .env.local   # optional: fill WORKOS_* for signed-in accounts
bun run dev                  # dev server at http://localhost:3005
```

Public repo paste works without any auth env vars. Optional accounts use WorkOS AuthKit (see [docs/AUTH.md](docs/AUTH.md)). GitHub App connect, Redis, and Agent each need their own env; `.env.example` lists them.

Other commands:

```bash
bun run build      # production build
bun run start      # serve the production build
bun run test       # unit tests
bun run test:e2e   # Playwright (phone + laptop)
bun run lint       # ESLint --fix
bun run typecheck  # tsc --noEmit (TypeScript strict)
```

Contributors and agents: read [AGENTS.md](AGENTS.md) first.

### Home graph snapshot

The frosted, slowly scrolling home background uses a compact snapshot of Chronos's
latest 80 published commits, generated with the repo view's layout and SVG paths.
It uses the repo view's left inset and 100% zoom dimensions, without stretching.
Only geometry is saved; home visits and builds never fetch or regenerate it.
Reduced-motion preferences keep it still. Refresh explicitly:

```bash
git fetch origin main
bun run capture:home-graph
```

Capture requires the Chronos origin and reads only `origin/main`. The generated
asset lives at `components/background/chronos-graph.json`.

## License

[Apache License 2.0](LICENSE) — Copyright 2026 Coalescence Labs. Free to use, fork, self-host, and modify, with an explicit patent grant.
