// SPDX-License-Identifier: AGPL-3.0-or-later

// In-memory SSE connection registry.
// Maps userId → ordered list of active connections for that user, and
// sessionId → the same connections, so a signed-out session's streams can be
// closed without touching that user's other devices/sessions.
// NOTE: single-process only — does not work across multiple Bun instances.
// If horizontal scaling is needed, replace with Redis pub/sub.

// Each event has a stable server-assigned id (crypto.randomUUID()).
// The SSE stream format uses:
//   id: <uuid>\n
//   data: <JSON>\n\n
// Events are dispatched as unnamed messages (no event: field) so the client's
// onmessage handler fires. Type routing is done via event.type in the JSON payload.
//
// A cap-evicted connection instead gets a *named* `evicted` SSE event (see
// EVICTED_FRAME below) before being closed. src/lib/sse-client.ts treats that
// as terminal and does not auto-reconnect, so evicting the oldest of several
// tabs sharing one account cannot turn into a reconnect storm that just
// evicts a different tab every few seconds.
//
// Teardown ownership: calling `controller.close()` from here does NOT run
// the owning ReadableStream's `cancel()` callback — that only fires when the
// *consumer* cancels the stream, never when the producer closes it. A route
// (src/routes/api/events/+server.ts) that only relied on its own `cancel()`
// to clear its `keepaliveTimer` would leak that interval forever once this
// registry closed the connection from the outside (eviction, closeSession) —
// the timer would keep firing and querying the database every tick for a
// stream nobody is reading anymore. To avoid that, `register()` accepts an
// optional `dispose` callback — the caller's own extra teardown (clear its
// keepalive timer, mark itself closed). The registry always removes the
// entry and closes the controller itself FIRST, then calls `dispose` purely
// as a courtesy notification; it never depends on what `dispose` does, so a
// caller that forgets to unregister in its own teardown (or a test double
// that's a no-op) can't leave a stale entry behind or spin the eviction loop
// forever.

import { dev } from '$app/env';
import type { NotificationEvent } from '#lib/notifications.js';

type Controller = ReadableStreamDefaultController<Uint8Array>;

type Entry = {
	userId: string;
	sessionId: string;
	controller: Controller;
	dispose: () => void;
};

// Cap connections per user — evicting the oldest keeps a compromised/leaked
// account (or just a lot of open tabs) from accumulating unbounded streams.
export const MAX_CONNECTIONS_PER_USER = 5;

// userId -> entries, oldest first.
const byUser = new Map<string, Entry[]>();
// sessionId -> entries for that session (normally 1, but a session cookie
// can be open in several tabs at once).
const bySession = new Map<string, Set<Entry>>();

// Set by closeAll() when shutdown begins. A request that was still awaiting
// auth when the signal arrived must not register a stream after the sweep —
// it would hold the adapter's graceful drain open for the full SHUTDOWN_TIMEOUT.
let draining = false;

/** True once shutdown has begun (closeAll() ran): no new streams may be opened. */
export function isDraining(): boolean {
	return draining;
}

/** Test-only: clears the draining flag set by closeAll(). */
export function resetDrainingForTests(): void {
	draining = false;
}

// @sveltejs/adapter-bun's graceful shutdown (SIGTERM/SIGINT) waits up to
// SHUTDOWN_TIMEOUT (30 s) for in-flight requests, and an open `/api/events`
// stream never finishes by itself — a deploy would hit the container's SIGKILL
// first. So on the same signals we mark the registry draining and close every
// SSE stream (clients reconnect on their own).
//
// Installed from the `init` hook, with a persistent `process.on` listener:
// - Installing later (on first request, or first stream) leaves windows where
//   a SIGTERM is missed — e.g. Kit awaits the lazy `route.endpoint()` import
//   BEFORE calling `handle`, so a stream could register after a missed signal
//   and hold the drain open.
// - But adapter-bun installs its own handlers only after `init` finishes
//   (handler.js awaits `server.init()`; index.js registers its listeners
//   afterwards). Until then nobody else will stop the process, and our
//   listener replaces the default termination — so the server would shrug off
//   a SIGTERM during migrations and go on to start listening.
//
// Hence readiness is tracked explicitly. At the end of `init`,
// `recordStartupListeners()` snapshots the SIGTERM/SIGINT listeners present
// then (ours, plus any other library's, e.g. Sentry's flush listener). The
// adapter counts as "ready" for a signal once a listener exists that is
// neither ours nor in that snapshot:
// - ready: close the streams and leave the rest to the adapter, which drains
//   and exits (a second signal force-exits through it);
// - not ready (startup, migrations, or the gap before the adapter installs
//   its handlers): close the streams and exit 128 + signo ourselves, which
//   mirrors default signal termination whatever other listeners exist.
//   (Re-raising with process.kill would not terminate while any other
//   listener is present.)
//
// The globalThis flag keeps a re-run of `init` from stacking duplicate
// listeners. Skipped in dev: there is no adapter drain there, and any SIGINT
// listener would stop the first Ctrl+C from exiting `vite dev`.
const SHUTDOWN_HANDLERS_KEY = Symbol.for('mutuvia.sseShutdownHandlers');
const SHUTDOWN_SIGNALS = ['SIGTERM', 'SIGINT'] as const;
type ShutdownSignal = (typeof SHUTDOWN_SIGNALS)[number];
const SIGNAL_NUMBERS: Record<ShutdownSignal, number> = { SIGTERM: 15, SIGINT: 2 };

type Listener = (...args: unknown[]) => void;

const shutdownListeners: Record<ShutdownSignal, () => void> = {
	SIGTERM: () => onShutdownSignal('SIGTERM'),
	SIGINT: () => onShutdownSignal('SIGINT')
};

// Listeners present when `init` finished; null while startup is still running.
let startupListeners: Record<ShutdownSignal, Listener[]> | null = null;

/** Call at the very end of `init`: everything registered so far is not the adapter. */
export function recordStartupListeners(): void {
	startupListeners = {
		SIGTERM: process.listeners('SIGTERM') as Listener[],
		SIGINT: process.listeners('SIGINT') as Listener[]
	};
}

/** Test-only: forgets the startup snapshot (back to "still starting up"). */
export function resetStartupListenersForTests(): void {
	startupListeners = null;
}

function adapterHasTakenOver(signal: ShutdownSignal): boolean {
	if (!startupListeners) return false;
	return (process.listeners(signal) as Listener[]).some(
		(listener) =>
			listener !== shutdownListeners[signal] && !startupListeners![signal].includes(listener)
	);
}

/** The signal listener: closes streams, and exits itself unless the adapter has taken over. */
export function onShutdownSignal(signal: ShutdownSignal): void {
	closeAll();
	if (adapterHasTakenOver(signal)) return;
	process.exit(128 + SIGNAL_NUMBERS[signal]);
}

export function ensureShutdownHandlers(): void {
	if (dev) return;
	const g = globalThis as Record<symbol, unknown>;
	if (g[SHUTDOWN_HANDLERS_KEY]) return;
	g[SHUTDOWN_HANDLERS_KEY] = true;
	for (const signal of SHUTDOWN_SIGNALS) {
		process.on(signal, shutdownListeners[signal]);
	}
}

const encoder = new TextEncoder();

const EVICTED_FRAME = encoder.encode('event: evicted\ndata: {}\n\n');

function removeEntry(entry: Entry): void {
	const userEntries = byUser.get(entry.userId);
	if (userEntries) {
		const idx = userEntries.indexOf(entry);
		if (idx !== -1) userEntries.splice(idx, 1);
		if (userEntries.length === 0) byUser.delete(entry.userId);
	}
	const sessionEntries = bySession.get(entry.sessionId);
	if (sessionEntries) {
		sessionEntries.delete(entry);
		if (sessionEntries.size === 0) bySession.delete(entry.sessionId);
	}
}

/**
 * The registry's own half of closing a connection: always removes it from
 * both maps and closes its controller, regardless of what (if anything) the
 * caller's `dispose` does. Only after that does it call `dispose`, so the
 * caller gets a chance to clear its own keepalive timer etc. — but the
 * registry's own bookkeeping never depends on that callback running, or
 * running correctly.
 */
function closeEntry(entry: Entry, evicted: boolean): void {
	removeEntry(entry);
	if (evicted) {
		try {
			entry.controller.enqueue(EVICTED_FRAME);
		} catch {
			// already gone
		}
	}
	try {
		entry.controller.close();
	} catch {
		// already closed/errored
	}
	entry.dispose();
}

/**
 * Register a stream controller for the given user + session.
 * Called when a new SSE connection is established. If the user is already
 * at the connection cap, the oldest connection is sent a terminal `evicted`
 * event and closed first.
 *
 * `dispose` is the caller's own extra teardown (e.g. clear its keepalive
 * timer, mark itself closed) — called once the registry has already
 * removed the entry and closed the controller, so it's safe for `dispose`
 * to also unregister/close redundantly (both are idempotent).
 *
 * Returns `false` (registering nothing) once shutdown has begun — see
 * `isDraining()`.
 */
export function register(
	userId: string,
	sessionId: string,
	controller: Controller,
	dispose: () => void = () => {}
): boolean {
	if (draining) return false;
	let userEntries = byUser.get(userId);
	if (!userEntries) {
		userEntries = [];
		byUser.set(userId, userEntries);
	}

	while (userEntries.length >= MAX_CONNECTIONS_PER_USER) {
		closeEntry(userEntries[0], true);
	}

	const entry: Entry = { userId, sessionId, controller, dispose };
	userEntries.push(entry);

	let sessionEntries = bySession.get(sessionId);
	if (!sessionEntries) {
		sessionEntries = new Set();
		bySession.set(sessionId, sessionEntries);
	}
	sessionEntries.add(entry);
	return true;
}

/**
 * Unregister a stream controller for the given user + session — removes it
 * from the registry's maps only, without closing anything or calling
 * `dispose`. Called by a route's own teardown when it is the one ending the
 * connection (client disconnect, self-detected invalid session) — calling
 * this directly (rather than going through `closeEntry`) is fine there
 * because the route itself already closes its own controller.
 */
export function unregister(userId: string, sessionId: string, controller: Controller): void {
	const userEntries = byUser.get(userId);
	const entry = userEntries?.find((e) => e.controller === controller && e.sessionId === sessionId);
	if (entry) removeEntry(entry);
}

/**
 * Closes every connection registered for the given session (no `evicted`
 * signal — the caller, e.g. a Better Auth sign-out hook, already knows this
 * session is gone). A browser sharing that session cookie across tabs will
 * have all of them closed; other sessions/devices for the same user are
 * untouched.
 */
export function closeSession(sessionId: string): void {
	const entries = bySession.get(sessionId);
	if (!entries) return;
	for (const entry of Array.from(entries)) {
		closeEntry(entry, false);
	}
}

/**
 * Marks the registry as draining (so no stream registers afterwards), then
 * closes every registered connection and empties the registry (no `evicted`
 * signal, so clients auto-reconnect). Used on SIGTERM/SIGINT: the adapter's
 * graceful shutdown waits for in-flight requests, and an open event stream
 * never finishes on its own, so without this a stop takes the full
 * SHUTDOWN_TIMEOUT. Each entry's `dispose` clears its keepalive timer.
 * Controllers that are already closed are tolerated.
 */
export function closeAll(): void {
	draining = true;
	for (const entries of Array.from(byUser.values())) {
		for (const entry of Array.from(entries)) {
			closeEntry(entry, false);
		}
	}
	byUser.clear();
	bySession.clear();
}

/**
 * Emit a NotificationEvent to all active SSE connections for the given user.
 * Errors on individual controllers (e.g. already-closed connections) are caught
 * and silently ignored so that one bad client cannot crash the fan-out loop.
 */
export function emit(userId: string, event: NotificationEvent): void {
	const entries = byUser.get(userId);
	const count = entries?.length ?? 0;
	if (!entries || count === 0) return;
	console.info(
		`[sse] emit ${event.type} → user ${userId} (${count} connection${count === 1 ? '' : 's'})`
	);

	const payload = `id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`;
	const encoded = encoder.encode(payload);

	for (const entry of entries) {
		try {
			entry.controller.enqueue(encoded);
		} catch {
			// The client disconnected between our registry check and the enqueue.
			// Ignore — the cancel() callback will clean up the controller.
		}
	}
}
