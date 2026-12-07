// SPDX-License-Identifier: AGPL-3.0-or-later

import * as Sentry from '@sentry/sveltekit';
import { auth } from '#lib/server/auth.js';
import { db, sqlite } from '#lib/server/db.js';
import { appUsers } from '#lib/server/schema.js';
import { eq } from 'drizzle-orm';
import { json } from '@sveltejs/kit';
import { config, validateConfig } from '#lib/config.js';
import { sequence, type Handle, type ServerInit } from '@sveltejs/kit/hooks';
import { paraglideMiddleware } from '#lib/paraglide/server.js';
import { svelteKitHandler } from 'better-auth/svelte-kit';
import { building, dev } from '$app/env';
import { getSessionUnlessSentryTunnel } from '#lib/server/sentry.js';
import { isStreamingEndpoint } from '#lib/server/sse-middleware.js';
import { closeAll as closeAllSseStreams } from '#lib/server/sse-registry.js';
import { extractAcceptUrl } from '#lib/share-url.js';
import { withTrustedIpHeader } from '#lib/server/trusted-ip.js';
import { applySecurityHeaders } from '#lib/server/security-headers.js';

// @sveltejs/adapter-bun's graceful shutdown (SIGTERM/SIGINT) waits up to
// SHUTDOWN_TIMEOUT (30 s) for in-flight requests, and an open `/api/events`
// stream never finishes by itself — a deploy would hit the container's SIGKILL
// first. So on the same signals we close every SSE stream (clients reconnect on
// their own). This only closes streams: it deliberately doesn't call
// process.exit() or stop the server — the adapter's own handler (registered
// later, on the same signals) does the draining and exiting. The globalThis
// flag keeps a re-run of `init` from stacking duplicate handlers. Skipped in
// dev: there is no adapter drain there, and any SIGINT listener would stop the
// first Ctrl+C from exiting `vite dev`.
const SHUTDOWN_HANDLERS_KEY = Symbol.for('mutuvia.sseShutdownHandlers');

function registerShutdownHandlers(): void {
	if (dev) return;
	const g = globalThis as Record<symbol, unknown>;
	if (g[SHUTDOWN_HANDLERS_KEY]) return;
	g[SHUTDOWN_HANDLERS_KEY] = true;
	for (const signal of ['SIGTERM', 'SIGINT'] as const) {
		process.once(signal, closeAllSseStreams);
	}
}

/**
 * Run Drizzle migrations once at server startup, before any request is served.
 * Using the init hook guarantees that the environment is fully set up and that
 * we are migrating the exact same database connection the rest of the app uses —
 * no env-var timing issues around DB_FILE_NAME / DATABASE_URL.
 */
export const init: ServerInit = async () => {
	registerShutdownHandlers();

	// Runs once when the server actually starts — never during `vite build`
	// or prerendering — so it's safe to throw here on missing/weak secrets
	// without breaking CI or the Docker build stage.
	validateConfig();

	if (config.dbProvider === 'pg') {
		const { migrate } = await import('drizzle-orm/bun-sql/migrator');
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		await migrate(db as any, { migrationsFolder: './drizzle/pg' });
	} else {
		const { migrate } = await import('drizzle-orm/bun-sqlite/migrator');
		sqlite!.exec('PRAGMA foreign_keys = OFF;');
		migrate(db, { migrationsFolder: './drizzle/sqlite' });
		sqlite!.exec('PRAGMA foreign_keys = ON;');
	}
};

// Web Share Target: the OS share sheet POSTs multipart/form-data to /share
// from the installed PWA. Kit's CSRF origin check runs BEFORE `handle`
// (respond.js), so a share POST must carry a same-origin `Origin` header, which
// browsers send for same-origin form posts; one without it gets Kit's 403 before
// reaching this hook. We only extract the accept URL from the form and 303 to it.
const shareHandle: Handle = async ({ event, resolve }) => {
	if (event.url.pathname === '/share' && event.request.method === 'POST') {
		const contentType = event.request.headers.get('content-type') ?? '';
		if (!contentType.toLowerCase().startsWith('multipart/form-data')) {
			return new Response(null, { status: 303, headers: { location: '/' } });
		}
		try {
			const data = await event.request.formData();
			const params = new URLSearchParams();
			for (const key of ['title', 'text', 'url'] as const) {
				const val = data.get(key);
				if (val) params.set(key, val.toString());
			}
			const acceptPath = extractAcceptUrl(params);
			return new Response(null, { status: 303, headers: { location: acceptPath ?? '/' } });
		} catch {
			return new Response(null, { status: 303, headers: { location: '/' } });
		}
	}
	return resolve(event);
};

const i18nHandle: Handle = ({ event, resolve }) => {
	return paraglideMiddleware(event.request, ({ locale }) => {
		return resolve(event, {
			transformPageChunk: ({ html }) => html.replace('%lang%', locale)
		});
	});
};

export const authHandle: Handle = async ({ event: incomingEvent, resolve }) => {
	// Must happen before ANY call that reaches Better Auth (including the
	// getSession below) — see trusted-ip.ts for why. `event.request` is
	// read-only in SvelteKit 3, so everything below (and `resolve`) works on
	// the derived event it returns.
	const event = withTrustedIpHeader(incomingEvent);

	const sessionLookup = await getSessionUnlessSentryTunnel(event.url.pathname, () =>
		auth.api.getSession({ headers: event.request.headers })
	);

	if (sessionLookup.skipped) {
		// Sentry feedback envelopes are tunneled through this endpoint and do not
		// require auth/session lookup.
		return resolve(event);
	}

	// Get session from Better Auth
	const { session } = sessionLookup;

	if (session) {
		event.locals.session = session.session;
		event.locals.user = session.user;

		// Look up app user
		const [appUser] = await db
			.select()
			.from(appUsers)
			.where(eq(appUsers.betterAuthUserId, session.user.id))
			.limit(1);

		event.locals.appUser = appUser || null;
	} else {
		event.locals.session = null;
		event.locals.user = null;
		event.locals.appUser = null;
	}

	// Guard (app) routes here — before load functions and actions run.
	// Layout guards are insufficient: page loads run in parallel with layouts,
	// and form actions bypass layout load functions entirely.
	if (event.route.id?.startsWith('/(app)')) {
		// Use 303 for POST/PUT/etc. so the browser follows up with GET;
		// 307 would forward the original method to the onboarding page.
		const status = event.request.method === 'GET' || event.request.method === 'HEAD' ? 307 : 303;
		// Returned (not thrown) so it flows through `handle`'s finalizeResponse
		// like every other response. Kit only negotiates JSON-vs-303 for
		// redirects it catches itself, so we shape the response ourselves.
		if (!event.locals.session) return redirectResponse(event.request, status, '/onboarding');
		if (!event.locals.appUser) return redirectResponse(event.request, status, '/onboarding/intro1');
	}

	// svelteKitHandler replaces the manual auth.handler() + resolve() calls.
	// It sets up Better Auth's AsyncLocalStorage request state context, routes
	// /api/auth/* to the auth handler, and delegates all other requests to resolve().
	return svelteKitHandler({ event, resolve, auth, building });
};

const mainSequence = sequence(Sentry.sentryHandle(), i18nHandle, shareHandle, authHandle);

/**
 * SvelteKit's `negotiate()` + `is_action_json_request()` (utils/http.js,
 * runtime/server/page/actions.js): does the Accept header prefer
 * `application/json` over `text/html`? `use:enhance` sends JSON; native form
 * posts from browsers send `text/html,...`. A missing or bare star-slash-star
 * Accept prefers JSON, since JSON is listed first.
 */
function prefersJson(accept: string): boolean {
	const parts: { type: string; subtype: string; q: number; i: number }[] = [];
	accept.split(',').forEach((str, i) => {
		const m = /^[ \t]*([^/ \t]+)\/([^; \t]+)[ \t]*(?:;[ \t]*q=([0-9.]+))?/.exec(str);
		if (m) parts.push({ type: m[1], subtype: m[2], q: +(m[3] ?? '1'), i });
	});
	parts.sort(
		(a, b) =>
			b.q - a.q ||
			Number(a.subtype === '*') - Number(b.subtype === '*') ||
			Number(a.type === '*') - Number(b.type === '*') ||
			a.i - b.i
	);
	const rank = (type: string, subtype: string) =>
		parts.findIndex(
			(p) => (p.type === type || p.type === '*') && (p.subtype === subtype || p.subtype === '*')
		);
	const json = rank('application', 'json');
	const html = rank('text', 'html');
	return json !== -1 && (html === -1 || json <= html);
}

/** True for a `use:enhance` form-action submission (Kit's `is_action_json_request`). */
function isActionJsonRequest(request: Request): boolean {
	return request.method === 'POST' && prefersJson(request.headers.get('accept') ?? '*/*');
}

/**
 * Builds the redirect Response returned by our own `authHandle` guard, in the
 * shape SvelteKit itself produces for one: an enhanced form action gets the
 * `{ type: 'redirect', status, location }` JSON (`action_json_redirect`) that
 * `enhance` turns into a client-side goto; everything else gets a plain 3xx.
 * (`__data.json` needs no special case: Kit converts a 3xx returned from
 * `handle` into its redirect-JSON form.)
 *
 * Differences from Kit's own handling of a thrown redirect: cookies set via
 * `event.cookies` before the guard are not merged into this response (nothing
 * sets cookies there today), and `x-sveltekit-version` is omitted. Also,
 * `isActionJsonRequest` doesn't check `route.page` the way Kit does; that's
 * fine because `(app)` has no `+server.ts` endpoints, but adding one would
 * change this.
 */
function redirectResponse(request: Request, status: number, location: string): Response {
	if (isActionJsonRequest(request)) {
		return json({ type: 'redirect', status, location });
	}
	return new Response(null, { status, headers: { location } });
}

function finalizeResponse(event: Parameters<Handle>[0]['event'], response: Response): Response {
	applySecurityHeaders(response, {
		pathname: event.url.pathname,
		isHttps: event.url.protocol === 'https:',
		appUrlIsHttps: config.appUrl.startsWith('https://'),
		authenticated: !!event.locals.user,
		hstsMaxAgeSeconds: config.hstsMaxAgeSeconds,
		hstsIncludeSubdomains: config.hstsIncludeSubdomains
	});
	return response;
}

/**
 * Applies the security headers (security-headers.ts) to every response that
 * reaches `handle`. These bypass it, by design:
 * - Kit's CSRF 403, the trailing-slash 308, `/_app/*` 404s and `/_app/env.js`,
 *   the 400 for a reserved `x-sveltekit-*` query param, and a `reroute` 500;
 * - data-request (`__data.json`) redirects: Kit replaces any 3xx returned from
 *   `handle` with a fresh redirect-JSON response, dropping our headers;
 * - static files served directly by the adapter (they keep their own Cache-Control);
 * - a non-redirect throw from a hook (e.g. `withTrustedIpHeader`'s fail-closed
 *   throw on `/api/auth`): Kit turns it into its fatal 500 without our headers.
 *
 * SSE streams bypass Sentry.sentryHandle(), which buffers response bodies for
 * tracing and breaks chunked delivery. Auth is still needed to identify the
 * user, so they go straight to authHandle.
 */
export const handle: Handle = async ({ event, resolve }) => {
	const response = isStreamingEndpoint(event.url.pathname)
		? await authHandle({ event, resolve })
		: await mainSequence({ event, resolve });
	return finalizeResponse(event, response);
};

export const handleError = Sentry.handleErrorWithSentry();
