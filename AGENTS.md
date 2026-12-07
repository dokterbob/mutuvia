# Mutuvia — Agent Instructions

> Mutual credit app for small communities. See [ROADMAP.md](ROADMAP.md) for what's done, what's next, and what's deferred.

## Context7 Library IDs

Use these with `mcp__context7__query-docs` for up-to-date documentation:

| Library                     | Context7 ID                          | Notes                                                           |
| --------------------------- | ------------------------------------ | --------------------------------------------------------------- |
| SvelteKit / Svelte 5        | `/sveltejs/svelte`                   | Runes, components, routing                                      |
| Svelte Docs (comprehensive) | `/websites/svelte_dev`               | 8203 snippets, tutorials + reference                            |
| Drizzle ORM                 | `/llmstxt/orm_drizzle_team_llms_txt` | SQLite + PostgreSQL schema, migrations, queries                 |
| Better Auth                 | `/llmstxt/better-auth_llms_txt`      | Phone OTP, email OTP, Drizzle adapter                           |
| shadcn-svelte               | `/llmstxt/shadcn-svelte_llms_txt`    | UI components, CLI, Bits UI                                     |
| Tailwind CSS v4             | `/websites/tailwindcss`              | Utility classes, CSS variables                                  |
| jose (JWT)                  | `/panva/jose`                        | JWT sign/verify, HS256                                          |
| Paraglide JS                | `/opral/paraglide-js`                | i18n message functions, locale strategy                         |
| bits-ui                     | `/llmstxt/bits-ui_llms_txt`          | Headless primitives (Popover, Dialog, Command, etc.)            |
| shadcn-svelte-extras        | `/ieedan/shadcn-svelte-extras`       | CopyButton, LanguageSwitcher, PhoneInput — installed via jsrepo |
| Prettier                    | `/prettier/prettier`                 | Code formatter — CLI flags, config, plugins                     |
| ESLint                      | `/eslint/eslint`                     | Linter — flat config, rules, CLI                                |

---

## Tech Stack

- **Framework**: SvelteKit 3 (Svelte 5 with Runes) via Vite 8; Kit options live in `vite.config.ts` (there is no `svelte.config.js`)
- **Runtime**: Bun (via `@sveltejs/adapter-bun`)
- **UI**: shadcn-svelte + Tailwind CSS v4
- **Auth**: Better Auth (SMS OTP via Prelude Verify, email OTP fallback)
- **ORM**: Drizzle ORM — SQLite (`bun:sqlite`, WAL mode, foreign keys ON) or PostgreSQL (`bun:sql`), selected via `DB_PROVIDER`
- **Database**: SQLite (default) or PostgreSQL — `better-sqlite3` as devDependency for Drizzle Kit SQLite migrations; local PG via `docker compose up -d`
- **i18n**: Paraglide JS v2 (EN, PT, NL, DE, ES) — translation files in `messages/`, generated output in `src/lib/paraglide/` (gitignored)
- **QR**: `qrcode` (client-side generation). QR/accept/send links carry a plain `crypto.randomUUID()` — the `payment_requests` primary key, not a signed token; amount/direction/note/name are read from the DB, never the URL.

## Key Conventions

- **Bun over Node.js**: Use `bun`, `bun run`, `bun test`, `bunx` for everything
- **Vite scripts use `bunx --bun`**: Required so `bun:sqlite` imports resolve at build time
- **Bun loads `.env` automatically**: Don't use dotenv
- **`DB_PROVIDER`**: Set to `sqlite` (default) or `pg`; controls which driver and schema module are loaded at runtime
- **Balance is always computed from the ledger** — never stored
- **Amounts are integers** (cents/smallest unit) — `formatAmount()` handles display
- **Connections are implicit** — upserted on transaction settlement, no friend management UI
- **Atomic settlement**: Insert transaction + update QR status + upsert connection in one database transaction (SQLite or PG)
- **Imports use `#lib/...`** with explicit extensions — `$lib` no longer exists in SvelteKit 3. `.ts` sources are imported as `.js` (`#lib/server/db.js` → `db.ts`), `.svelte.ts` as `.svelte.js`, barrels as `index.js`; `.svelte` stays `.svelte`.
- **Every new env var must be declared in `src/env.ts`** (`defineEnvVars`), or it is `undefined` — Kit 3's `$env/dynamic/*` is deprecated and only exposes declared vars. Read values via `$app/env/private` / `$app/env/public`. Schemas are permissive; `validateConfig()` in `src/lib/config.ts` still owns validation and defaults.
- **Patches** (`patchedDependencies`, each pinned to one exact version and ignored in `.github/dependabot.yml`; `scripts/check-dependabot-patches.test.ts` keeps the two in sync): `bun-git-hooks`, plus `@vite-pwa/sveltekit`, `@vite-pwa/workbox-build` and `@unplugin-pwa/core`, which polyfill `node:module`'s `findPackageJSON` that Bun lacks ([oven-sh/bun#23898](https://github.com/oven-sh/bun/issues/23898)) — remove those three once Bun ships it. See README → "Patched dependencies".
- **Real-time updates via SSE + Web Push** — `/api/events` streams notifications to open tabs; `web-push` (VAPID) delivers to backgrounded PWA users. Dedup via `SeenEventIds` FIFO set in the client.
- **The Android shell (`android/`) cannot be built without the Android SDK** — sandboxed agents have none, so CI is the compiler; keep the shell minimal.
- **Keep README.md in sync**: When changing the tech stack, project structure, scripts, or configuration, update `README.md` to reflect the change.

## Git Workflow

- **Always work on a branch** — never commit directly to `main`. Create a branch, open a PR, and let CI pass before merging.

## Code Quality

- **Run `bun install` first** — the pre-commit hook is registered by `bun install` via `bun-git-hooks`. Without it, linting won't run and the hook may not be present.
- **Generate Paraglide output before type-checking** — `src/lib/paraglide/` is gitignored and must exist before `svelte-check` runs. The pre-commit hook generates it automatically via `bun run check`, but if you run `svelte-check` directly on a fresh clone you need `bun run dev` or `bun run build` first.
- **`CLAUDE.md` is a symlink to `AGENTS.md`** — edit only `AGENTS.md`.
- **Pre-commit hook** runs via `bun-git-hooks` (installed by `bun install`). Staged-lint rules apply to staged files only:
  - `*` → `prettier --write --ignore-unknown` (format staged files only)
  - `**/*.{js,ts}` → `eslint --fix` (lint staged files only)
  - Run `bun run check` manually before submitting code — svelte-check is project-wide and not in the hook.
  - To skip the hook: `SKIP_BUN_GIT_HOOKS=1 git commit`
- **Before submitting code**, run `bun run lint:fix` first (formats + ESLint auto-fix), then run the following in parallel to catch remaining issues:
  - `bun run check` (type-check)
  - `bun run test` (unit tests)
  - `bunx playwright test` (E2E tests)

## Scripts

| Command                      | Description                                   |
| ---------------------------- | --------------------------------------------- |
| `bun run dev`                | Start dev server (Vite + Bun)                 |
| `bun run build`              | Production build                              |
| `bun run check`              | Type-check (svelte-check)                     |
| `bun run lint`               | Prettier check + ESLint                       |
| `bun run lint:fix`           | Prettier write + ESLint fix (includes format) |
| `bun run format`             | Auto-format only (subset of lint:fix)         |
| `bun run test`               | Run unit tests (vitest)                       |
| `bunx playwright test`       | Run E2E tests                                 |
| `bun run db:generate:sqlite` | Generate Drizzle migration (SQLite)           |
| `bun run db:generate:pg`     | Generate Drizzle migration (PostgreSQL)       |
| `bun run db:migrate`         | Apply migrations (honours `DB_PROVIDER`)      |
| `bun run db:push:pg`         | Push schema to local PG (no migration)        |
| `bun run db:seed`            | Seed test data (3 users, 2 transactions)      |
| `docker compose up -d`       | Start local PostgreSQL container              |
| `bun run generate-secret`    | Generate a secure BETTER_AUTH_SECRET          |

## Testing

**Approach**: TDD + BDD-style naming (`describe`/`test`, nested Given-When-Then) — tests are the spec.

**Layers**: unit (`foo.test.ts` co-located with source) → E2E (`e2e/`).

```ts
import { describe, test, expect } from 'vitest';
```

See [docs/testing.md](docs/testing.md) for full testing practices.

## E2E Testing (Playwright)

Run with: `bunx playwright test` (starts dev server automatically).

**Always use subagents for Playwright browser inspection** — Playwright MCP tools are context-heavy.

**Always use subagents for writing or editing E2E tests** — Playwright test files are context-heavy and burn tokens quickly in the main conversation.

### Key patterns

- **Hydration**: Use `goto()` from `e2e/test-utils.ts` instead of `page.goto()` — waits for `body.hydrated` before returning. bits-ui components aren't active until hydration completes.
- **bits-ui portals**: Wait for portal content to mount after clicking a trigger (e.g. `await expect(page.getByRole('menu')).toBeVisible()`) before asserting on items inside.
- **Do NOT** add `reducedMotion: 'reduce'` to playwright.config.ts — breaks bits-ui portal mounting.
- **Thread safety**: Tests run in parallel locally (`fullyParallel: true`). Use the `email` fixture (from `e2e/test-utils.ts`) in all test files — it derives unique addresses from the test filename, making collisions impossible: `email('sender')` → `e2e-{filename}-sender@test.example`. Never add shared email exports to `test-utils.ts`.

## Key Files

- `vite.config.ts` — Vite + SvelteKit config (`kit` options incl. CSP, `@sveltejs/adapter-bun`, PWA via `withPwa`, Vitest projects)
- `src/env.ts` — Declares every env var (`defineEnvVars`); undeclared vars are not exposed
- `src/pwa/service-worker.ts` — Service worker (own `tsconfig.json`, type-checked by `bun run check`)
- `src/lib/config.ts` — All env-var configuration (lazy getters), including `dbProvider`
- `src/lib/server/schema.ts` — Re-exports the active schema (delegates to `schema.sqlite.ts` or `schema.pg.ts`)
- `src/lib/server/schema.sqlite.ts` — Drizzle schema for SQLite (user, session, account, verification, appUsers, transactions, payment_requests, connections)
- `src/lib/server/schema.pg.ts` — Drizzle schema for PostgreSQL (same tables, PG types)
- `src/lib/server/db.ts` — Drizzle db instance (delegates to `db.sqlite.ts` or `db.pg.ts` based on `DB_PROVIDER`)
- `src/lib/server/db.sqlite.ts` — SQLite driver setup (`bun:sqlite`, WAL mode)
- `src/lib/server/db.pg.ts` — PostgreSQL driver setup (`bun:sql`)
- `drizzle.config.sqlite.ts` / `drizzle.config.pg.ts` — Drizzle Kit configs per provider
- `docker-compose.yml` — Local PostgreSQL container
- `src/lib/server/auth.ts` — Better Auth server setup
- `src/lib/server/balance.ts` — `getBalance`, `formatAmount`, `getConnections`
- `src/lib/server/settlement.ts` — Delegates to `settlement.sqlite.ts`/`settlement.pg.ts`: atomic insert transaction + update `payment_requests` status + upsert connection, one DB transaction
- `src/lib/server/amount.ts` — `parseAmount()`: strict amount parsing + `MAX_TRANSACTION_AMOUNT` bound
- `src/lib/server/qr.ts` — `buildPaymentRequestUrl`/`buildReusableUrl`: plain `/accept/{id}` and `/send/{id}` URL builders (`id` is a `crypto.randomUUID()`, not a signed token — no JWT since v0.3.0)
- `src/lib/server/qr-expiry.ts` — QR expiry preset validation (`QR_TTL_SECONDS`/`REUSABLE_QR_TTL_SECONDS`/`QR_MAX_TTL_SECONDS`)
- `src/lib/server/push-endpoint.ts` — Push endpoint/keys validation + host allowlist (SSRF guard)
- `src/lib/server/otp-throttle.ts` — Per-destination OTP send throttle (phone/email), independent of Better Auth's own rate limiter
- `src/lib/server/security-headers.ts` — CSP/HSTS/cache-control headers applied in `hooks.server.ts`
- `src/lib/sentry-scrub.ts` — Shared PII scrubber for Sentry `beforeSend`/`beforeSendTransaction` (client + server)
- `src/lib/notifications.ts` — Typed `NotificationEvent` union, `SeenEventIds` dedup, `handleNotificationEvent` dispatcher
- `src/lib/sse-client.ts` — `SseManager` singleton: SSE connection + SW message bridge
- `src/lib/sw-router.ts` — Push routing: focused window → postMessage, else → OS notification
- `src/lib/server/sse-registry.ts` — In-memory per-user SSE controller registry + `emit()`
- `src/lib/server/push-sender.ts` — Best-effort Web Push delivery, stale sub cleanup
- `messages/` — EN/PT/NL translation JSON files (Paraglide source)
- `src/lib/paraglide/` — Generated Paraglide runtime (gitignored; regenerated by Vite plugin on dev/build)
- `project.inlang/settings.json` — Paraglide project config (locales, base locale)
- `src/hooks.server.ts` — Auth session resolution, appUser lookup
- `src/routes/onboarding/` — 9-step onboarding flow
- `src/routes/(app)/` — Authenticated app screens (home, send, receive, history, settings)
- `src/routes/accept/[token]/` — QR acceptance screen
- `android/` — Android TWA shell (Gradle project; see `docs/android.md`)
- `src/routes/.well-known/assetlinks.json/+server.ts` — Digital Asset Links for the Android app
- `.github/workflows/android.yml` — Android CI and signed-APK release to GitHub Releases
