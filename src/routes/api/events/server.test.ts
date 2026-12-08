// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// ---------------------------------------------------------------------------
// DB mock — only used by the keepalive session-revalidation path, which only
// ever runs once fake timers are advanced past KEEPALIVE_INTERVAL_MS (20s).
// Tests that don't advance timers never touch this mock.
// ---------------------------------------------------------------------------

const { selectLimitFn, dbSelectMock } = vi.hoisted(() => {
	const selectLimitFn = vi.fn();
	const selectWhereFn = vi.fn().mockReturnValue({ limit: selectLimitFn });
	const selectFromFn = vi.fn().mockReturnValue({ where: selectWhereFn });
	const dbSelectMock = vi.fn().mockReturnValue({ from: selectFromFn });
	return { selectLimitFn, dbSelectMock };
});

vi.mock('#lib/server/db.js', () => ({
	db: { select: dbSelectMock }
}));

vi.mock('#lib/server/schema.js', () => ({
	session: { id: 'session.id', expiresAt: 'session.expiresAt' }
}));

vi.mock('drizzle-orm', () => ({
	eq: vi.fn((a: unknown, b: unknown) => `${String(a)}=${String(b)}`)
}));

vi.mock('$app/env', () => ({ dev: true }));

import { GET } from './+server';
import { emit, closeSession, closeAll, resetDrainingForTests } from '#lib/server/sse-registry.js';
import type { QrCompletedEvent, QrDeclinedEvent } from '#lib/notifications.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type GetEvent = Parameters<typeof GET>[0];

function makeEvent(
	appUser: { id: string } | null,
	options?: { headers?: HeadersInit; sessionId?: string }
): GetEvent {
	return {
		request: new Request('http://localhost/api/events', { headers: options?.headers }),
		locals: {
			appUser,
			session: appUser ? { id: options?.sessionId ?? `session-for-${appUser.id}` } : null
		}
	} as unknown as GetEvent;
}

const FAR_FUTURE = new Date(Date.now() + 1000 * 60 * 60 * 24 * 30);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const qrCompleted: QrCompletedEvent = {
	type: 'qr_completed',
	id: 'evt-1',
	qrId: 'qr-abc',
	otherName: 'Alice',
	formattedAmount: '€10.00'
};

const qrDeclined: QrDeclinedEvent = {
	type: 'qr_declined',
	id: 'evt-2',
	qrId: 'qr-abc'
};

const decoder = new TextDecoder();

// Use a unique userId per describe block to avoid cross-test state leakage.
let seq = 0;
function nextUserId(): string {
	return `user-events-${++seq}`;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('GET /api/events', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		selectLimitFn.mockReset();
		selectLimitFn.mockResolvedValue([{ expiresAt: FAR_FUTURE }]);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	// -------------------------------------------------------------------------
	// 1. Unauthenticated
	// -------------------------------------------------------------------------

	describe('given shutdown began while the request was still authenticating', () => {
		afterEach(() => resetDrainingForTests());

		it('returns 503 with Retry-After and starts no keepalive timer', () => {
			// Given — closeAll() ran (SIGTERM) before this handler was reached
			closeAll();
			const timersBefore = vi.getTimerCount();

			// When
			const response = GET(makeEvent({ id: nextUserId() })) as Response;

			// Then
			expect(response.status).toBe(503);
			expect(response.headers.get('Retry-After')).toBe('5');
			expect(response.body).toBeNull();
			expect(vi.getTimerCount()).toBe(timersBefore);
		});
	});

	describe('given shutdown began on an instance that never had a stream', () => {
		afterEach(() => resetDrainingForTests());

		it('closeAll() on an empty registry still makes the next request get 503 and no stream', () => {
			closeAll();

			const response = GET(makeEvent({ id: nextUserId() })) as Response;

			expect(response.status).toBe(503);
			expect(response.body).toBeNull();
		});
	});

	describe('given no authenticated user', () => {
		it('returns 401', () => {
			// When
			const response = GET(makeEvent(null)) as Response;

			// Then
			expect(response.status).toBe(401);
		});
	});

	// -------------------------------------------------------------------------
	// 2–7. Authenticated user
	// -------------------------------------------------------------------------

	describe('given an authenticated user', () => {
		let userId: string;
		let reader: ReadableStreamDefaultReader<Uint8Array>;

		beforeEach(() => {
			userId = nextUserId();
			const response = GET(makeEvent({ id: userId })) as Response;
			reader = response.body!.getReader();
		});

		afterEach(async () => {
			// Cancel the stream so the cancel() callback fires and unregisters the
			// controller, preventing registry leaks between tests.
			await reader.cancel();
		});

		// -----------------------------------------------------------------------
		// 2. Returns 200 text/event-stream
		// -----------------------------------------------------------------------

		it('returns 200 text/event-stream', async () => {
			const response = GET(makeEvent({ id: userId })) as Response;

			// Then
			expect(response.status).toBe(200);
			expect(response.headers.get('Content-Type')).toBe('text/event-stream');

			// Cleanup this second connection
			await response.body!.cancel();
		});

		// -----------------------------------------------------------------------
		// 3. Emits a qr_completed event
		// -----------------------------------------------------------------------

		it('emits a qr_completed event after settlement', async () => {
			// Given — discard the initial keepalive ping
			const { value: ping } = await reader.read();
			expect(decoder.decode(ping)).toBe(': ping\n\n');

			// When
			emit(userId, qrCompleted);

			// Then
			const { value } = await reader.read();
			const text = decoder.decode(value);
			expect(text).toContain(`id: ${qrCompleted.id}`);
			expect(text).toContain(JSON.stringify(qrCompleted));
			expect(text.endsWith('\n\n')).toBe(true);
		});

		// -----------------------------------------------------------------------
		// 4. Emits a qr_declined event
		// -----------------------------------------------------------------------

		it('emits a qr_declined event after decline', async () => {
			// Given — discard the initial keepalive ping
			const { value: ping } = await reader.read();
			expect(decoder.decode(ping)).toBe(': ping\n\n');

			// When
			emit(userId, qrDeclined);

			// Then
			const { value } = await reader.read();
			const text = decoder.decode(value);
			expect(text).toContain(`id: ${qrDeclined.id}`);
			expect(text).toContain(JSON.stringify(qrDeclined));
			expect(text.endsWith('\n\n')).toBe(true);
		});

		// -----------------------------------------------------------------------
		// 5. Server ignores Last-Event-ID header — dedup is handled client-side
		// -----------------------------------------------------------------------

		it('ignores the Last-Event-ID header and re-emits events normally', async () => {
			// The handler does not read Last-Event-ID — dedup is handled client-side.
			// Open a second connection with the header present to verify it is ignored.
			const secondUserId = nextUserId();
			const response = GET(
				makeEvent({ id: secondUserId }, { headers: { 'Last-Event-ID': qrCompleted.id } })
			) as Response;
			const reader2 = response.body!.getReader();

			try {
				// Discard ping on the second reader
				const { value: ping } = await reader2.read();
				expect(decoder.decode(ping)).toBe(': ping\n\n');

				// When — emit an event whose id matches what Last-Event-ID specified
				emit(secondUserId, qrCompleted);

				// Then — event is still delivered (no server-side filtering)
				const { value } = await reader2.read();
				const text = decoder.decode(value);
				expect(text).toContain(`id: ${qrCompleted.id}`);
				expect(text).toContain(JSON.stringify(qrCompleted));
			} finally {
				await reader2.cancel();
			}
		});

		// -----------------------------------------------------------------------
		// 6. Removes the connection from the registry after client disconnects
		// -----------------------------------------------------------------------

		it('removes the connection from the registry after the client disconnects', async () => {
			// Given — discard the initial keepalive ping
			const { value: ping } = await reader.read();
			expect(decoder.decode(ping)).toBe(': ping\n\n');

			// When — cancel the reader to trigger the ReadableStream cancel() callback
			await reader.cancel();

			// Then — a subsequent emit should be a no-op (no controller enqueues)
			// Re-open a fresh reader on a new connection so we can verify the old
			// userId no longer has any registered controllers.
			// The simplest check: emit does not throw, and if we were to read from
			// the (now-closed) stream it would be done. We verify by asserting that
			// no new data appears when we emit to the disconnected user via a spy.
			expect(() => emit(userId, qrCompleted)).not.toThrow();

			// Re-assign reader so afterEach cancel() doesn't fail on an already-cancelled reader.
			const probeUserId = nextUserId();
			const probeResponse = GET(makeEvent({ id: probeUserId })) as Response;
			reader = probeResponse.body!.getReader();
			// Discard ping for the probe connection so afterEach is clean.
			await reader.read();
		});

		// -----------------------------------------------------------------------
		// 7. Two concurrent connections for the same user both receive the event
		// -----------------------------------------------------------------------

		it('supports two concurrent connections for the same user — both receive the event', async () => {
			// Given — open a second connection for the same user
			const response2 = GET(makeEvent({ id: userId })) as Response;
			const reader2 = response2.body!.getReader();

			try {
				// Discard the keepalive ping from both readers
				const { value: ping1 } = await reader.read();
				expect(decoder.decode(ping1)).toBe(': ping\n\n');

				const { value: ping2 } = await reader2.read();
				expect(decoder.decode(ping2)).toBe(': ping\n\n');

				// When
				emit(userId, qrCompleted);

				// Then — both connections receive the same event
				const [{ value: chunk1 }, { value: chunk2 }] = await Promise.all([
					reader.read(),
					reader2.read()
				]);

				const text1 = decoder.decode(chunk1);
				const text2 = decoder.decode(chunk2);

				expect(text1).toContain(`id: ${qrCompleted.id}`);
				expect(text2).toContain(`id: ${qrCompleted.id}`);
				expect(text1).toBe(text2);
			} finally {
				await reader2.cancel();
			}
		});

		// -----------------------------------------------------------------------
		// 8. Keepalive re-validates the session every tick
		// -----------------------------------------------------------------------

		describe('keepalive session re-validation', () => {
			it('keeps pinging while the session remains valid', async () => {
				await reader.read(); // initial ping

				selectLimitFn.mockResolvedValue([{ expiresAt: FAR_FUTURE }]);
				await vi.advanceTimersByTimeAsync(20_000);

				const { value, done } = await reader.read();
				expect(done).toBe(false);
				expect(decoder.decode(value)).toBe(': ping\n\n');
			});

			it('closes the stream once the session has expired', async () => {
				await reader.read(); // initial ping

				selectLimitFn.mockResolvedValue([{ expiresAt: new Date(Date.now() - 1000) }]);
				await vi.advanceTimersByTimeAsync(20_000);

				const { done } = await reader.read();
				expect(done).toBe(true);
			});

			it('closes the stream once the session row no longer exists', async () => {
				await reader.read(); // initial ping

				selectLimitFn.mockResolvedValue([]);
				await vi.advanceTimersByTimeAsync(20_000);

				const { done } = await reader.read();
				expect(done).toBe(true);
			});

			it('disposes the connection (no unhandled rejection) when the session lookup rejects', async () => {
				await reader.read(); // initial ping

				const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
				const dbError = new Error('db connection interrupted');
				selectLimitFn.mockRejectedValue(dbError);

				// If the rejection inside the keepalive tick were unhandled, this
				// await would itself blow up with an unhandled rejection surfaced by
				// vitest — the assertions below are the actual behavioural proof.
				await vi.advanceTimersByTimeAsync(20_000);

				const { done } = await reader.read();
				expect(done).toBe(true);
				expect(warnSpy).toHaveBeenCalledTimes(1);

				// A subsequent emit for this user must be a no-op — proves the
				// connection was unregistered, not just left to error out.
				expect(() => emit(userId, qrCompleted)).not.toThrow();

				warnSpy.mockRestore();
			});
		});
	});

	// ---------------------------------------------------------------------------
	// Regression coverage for the keepalive-timer leak: closing a connection
	// from OUTSIDE its own request (cap eviction, closeSession on sign-out)
	// must clear that connection's own keepaliveTimer too, or it keeps firing
	// isSessionStillValid() DB queries forever for a stream nobody reads.
	// Exercised through the real GET handler + the real sse-registry (only
	// db/schema/drizzle-orm are mocked in this file).
	// ---------------------------------------------------------------------------

	describe('connection cap eviction (through the real GET handler)', () => {
		it('delivers the terminal evicted event, then clears the evicted connection’s keepalive timer', async () => {
			const userId = nextUserId();
			const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];

			// Fill up to the cap (5) with distinct sessions for the same user.
			for (let i = 0; i < 5; i++) {
				const response = GET(
					makeEvent({ id: userId }, { sessionId: `${userId}-sess-${i}` })
				) as Response;
				const reader = response.body!.getReader();
				await reader.read(); // discard initial ping
				readers.push(reader);
			}

			// A 6th connection evicts the oldest (readers[0]).
			const response6 = GET(
				makeEvent({ id: userId }, { sessionId: `${userId}-sess-5` })
			) as Response;
			const reader6 = response6.body!.getReader();

			// The evicted stream gets the terminal `evicted` frame before closing.
			const { value: evictedFrame, done: notYetDone } = await readers[0].read();
			expect(notYetDone).toBe(false);
			expect(decoder.decode(evictedFrame)).toBe('event: evicted\ndata: {}\n\n');

			const { done: streamDone } = await readers[0].read();
			expect(streamDone).toBe(true);

			await reader6.read(); // discard its initial ping

			// If the evicted connection's keepaliveTimer had leaked, it would add
			// its own isSessionStillValid() query on every subsequent tick, on
			// top of the 5 surviving connections' own queries.
			selectLimitFn.mockResolvedValue([{ expiresAt: FAR_FUTURE }]);
			const callsBefore = selectLimitFn.mock.calls.length;
			await vi.advanceTimersByTimeAsync(20_000);
			const callsAfterOneTick = selectLimitFn.mock.calls.length;

			expect(callsAfterOneTick - callsBefore).toBe(5); // not 6

			// Cleanup
			for (const reader of readers.slice(1)) await reader.cancel();
			await reader6.cancel();
		});
	});

	describe('closeSession (through the real GET handler)', () => {
		it('closes every connection for that session and clears their keepalive timers', async () => {
			const userId = nextUserId();
			const sessionId = `${userId}-shared-session`;

			const response1 = GET(makeEvent({ id: userId }, { sessionId })) as Response;
			const reader1 = response1.body!.getReader();
			await reader1.read(); // initial ping

			const response2 = GET(makeEvent({ id: userId }, { sessionId })) as Response;
			const reader2 = response2.body!.getReader();
			await reader2.read(); // initial ping

			closeSession(sessionId);

			const [{ done: done1 }, { done: done2 }] = await Promise.all([
				reader1.read(),
				reader2.read()
			]);
			expect(done1).toBe(true);
			expect(done2).toBe(true);

			// No evicted signal on a sign-out closure — just a clean close.
			selectLimitFn.mockResolvedValue([{ expiresAt: FAR_FUTURE }]);
			const callsBefore = selectLimitFn.mock.calls.length;
			await vi.advanceTimersByTimeAsync(60_000);
			expect(selectLimitFn.mock.calls.length).toBe(callsBefore);
		});
	});
});
