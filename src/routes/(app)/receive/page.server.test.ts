// SPDX-License-Identifier: AGPL-3.0-or-later
// Regression test: after resuming a paused reusable QR from the home page,
// the resume action must redirect with 303 (not 307) so the browser follows
// the redirect with a GET instead of re-POSTing. A 307 redirect to
// `/receive?qrId=<id>` causes a POST without an action specifier → SvelteKit
// returns 404.
//
// Also covers the amount-validation fix: `createQr` used to parse the
// submitted amount with `parseFloat`, which accepted exponential notation,
// "Infinity", and unbounded values. It now delegates to the shared
// `parseAmount()` (unit-tested in `#lib/server/amount.test.ts`) — those tests
// below only check that the route wires it up and rejects cleanly, not every
// parsing edge case again. receive/+page.server.ts is special in that an
// empty amount is valid for a *reusable* request (open amount) but invalid
// for a one-time request.

import { describe, it, test, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Sentinel for redirect — lets tests detect the normal exit path without crashing
// ---------------------------------------------------------------------------

class MockRedirect extends Error {
	constructor(
		public status: number,
		public location: string
	) {
		super(`Redirect: ${status} → ${location}`);
		this.name = 'MockRedirect';
	}
}

// ---------------------------------------------------------------------------
// All mock factories in vi.hoisted() so they are available when vi.mock()
// factory callbacks execute (Vitest hoists vi.mock() calls to the top).
// ---------------------------------------------------------------------------

const {
	redirectMock,
	resumePaymentRequestMock,
	getPendingItemByIdMock,
	buildReusableUrlMock,
	dbInsertMock,
	insertValuesFn
} = vi.hoisted(() => {
	const redirectMock = vi.fn().mockImplementation((status: number, location: string) => {
		throw new MockRedirect(status, location);
	});
	const insertValuesFn = vi.fn().mockResolvedValue(undefined);
	const dbInsertMock = vi.fn().mockReturnValue({ values: insertValuesFn });

	return {
		redirectMock,
		resumePaymentRequestMock: vi.fn().mockResolvedValue(undefined),
		getPendingItemByIdMock: vi.fn(),
		buildReusableUrlMock: vi.fn((id: string) => `http://localhost/send/${id}`),
		dbInsertMock,
		insertValuesFn
	};
});

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------

// Sentry's SvelteKit plugin wraps the load function and inspects event.request —
// mock it out so tests can call load/actions directly without a full Sentry environment.
vi.mock('@sentry/sveltekit', () => ({
	wrapLoadWithSentry: (fn: unknown) => fn,
	wrapServerLoadWithSentry: (fn: unknown) => fn,
	sentryHandle: () => async (input: { event: unknown; resolve: (e: unknown) => unknown }) =>
		input.resolve(input.event),
	handleErrorWithSentry: vi.fn()
}));

vi.mock('@sveltejs/kit', () => ({
	redirect: redirectMock,
	fail: vi.fn((status: number, data: unknown) => ({ status, ...(data as object) })),
	error: vi.fn((_status: number, msg: unknown) => {
		throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
	})
}));

vi.mock('#lib/server/payment-requests.js', () => ({
	getPendingItemById: getPendingItemByIdMock,
	pausePaymentRequest: vi.fn().mockResolvedValue(undefined),
	resumePaymentRequest: resumePaymentRequestMock,
	archivePaymentRequest: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('#lib/server/qr.js', () => ({
	buildPaymentRequestUrl: vi.fn((id: string) => `http://localhost/accept/${id}`),
	buildReusableUrl: buildReusableUrlMock
}));

vi.mock('#lib/server/db.js', () => ({
	db: {
		insert: dbInsertMock,
		update: vi.fn().mockReturnValue({
			set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) })
		})
	}
}));

vi.mock('#lib/server/schema.js', () => ({
	paymentRequests: 'paymentRequests'
}));

vi.mock('drizzle-orm', () => ({
	eq: vi.fn((a: unknown, b: unknown) => `${String(a)}=${String(b)}`),
	and: vi.fn((...args: unknown[]) => args.join('&&'))
}));

vi.mock('#lib/config.js', () => ({
	config: {
		appName: 'Mutuvia',
		unitCode: 'EUR',
		qrTtlSeconds: 300,
		reusableQrTtlSeconds: null,
		qrMaxTtlSeconds: null,
		appUrl: 'http://localhost',
		maxTransactionAmount: 100_000_000
	}
}));

vi.mock('#lib/server/currency.js', () => ({
	currencyFractionDigits: vi.fn(() => 2)
}));

vi.mock('#lib/server/share-text.js', () => ({
	shareText: vi.fn(() => 'Pay me on Mutuvia')
}));

// Import AFTER mocks are registered
import { actions, load } from './+page.server';

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const USER_ID = 'user-123';
const QR_ID = 'reusable-qr-abc';

function makeResumeEvent(qrId = QR_ID): Parameters<(typeof actions)['resume']>[0] {
	const formData = new FormData();
	formData.set('qrId', qrId);
	return {
		request: new Request('http://localhost/receive', { method: 'POST', body: formData }),
		locals: {
			session: { id: 'session-1' },
			appUser: { id: USER_ID, displayName: 'Alice' }
		},
		url: new URL('http://localhost/receive'),
		cookies: { set: vi.fn(), get: vi.fn(), delete: vi.fn() }
	} as unknown as Parameters<(typeof actions)['resume']>[0];
}

function makeLoadEvent(qrId?: string): Parameters<typeof load>[0] {
	const urlStr = qrId ? `http://localhost/receive?qrId=${qrId}` : 'http://localhost/receive';
	return {
		locals: {
			session: { id: 'session-1' },
			appUser: { id: USER_ID, displayName: 'Alice' }
		},
		request: new Request(urlStr, { method: 'GET' }),
		url: new URL(urlStr),
		route: { id: '/(app)/receive' },
		cookies: { set: vi.fn(), get: vi.fn(), delete: vi.fn() }
	} as unknown as Parameters<typeof load>[0];
}

function makeCreateQrEvent(
	amount: string | null,
	reusable = false,
	expiryPreset?: string
): Parameters<(typeof actions)['createQr']>[0] {
	const formData = new FormData();
	if (amount !== null) formData.set('amount', amount);
	if (reusable) formData.set('reusable', 'on');
	if (expiryPreset !== undefined) formData.set('expiryPreset', expiryPreset);
	return {
		request: { formData: () => Promise.resolve(formData) },
		locals: {
			session: { id: 'session-1' },
			appUser: { id: USER_ID, displayName: 'Alice' }
		}
	} as unknown as Parameters<(typeof actions)['createQr']>[0];
}

/** Run an action and swallow MockRedirects (the normal exit path). */
async function catchRedirect(fn: () => unknown): Promise<MockRedirect | undefined> {
	try {
		await fn();
		return undefined;
	} catch (e) {
		if (e instanceof MockRedirect) return e;
		throw e;
	}
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('resume action — reusable QR redirect (regression: issue #resume-404)', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		redirectMock.mockImplementation((status: number, location: string) => {
			throw new MockRedirect(status, location);
		});
		resumePaymentRequestMock.mockResolvedValue(undefined);
	});

	describe('Given a paused reusable QR that is being resumed', () => {
		it('When resume action is called → calls resumePaymentRequest with the correct qrId and userId', async () => {
			await catchRedirect(() => actions.resume(makeResumeEvent()));

			expect(resumePaymentRequestMock).toHaveBeenCalledWith(QR_ID, USER_ID);
		});

		it('When resume action is called → redirects to /receive?qrId=<id>', async () => {
			const caught = await catchRedirect(() => actions.resume(makeResumeEvent()));

			expect(caught).toBeDefined();
			expect(caught?.location).toBe(`/receive?qrId=${QR_ID}`);
		});

		it('When resume action is called → uses 303 redirect (not 307) so browser follows with GET', async () => {
			// A 307 redirect preserves the POST method — the browser would re-POST to
			// `/receive?qrId=<id>`, which has no matching action → SvelteKit returns 404.
			// A 303 redirect always uses GET, landing cleanly on the receive page.
			const caught = await catchRedirect(() => actions.resume(makeResumeEvent()));

			expect(caught).toBeDefined();
			expect(caught?.status).toBe(303);
		});
	});
});

describe('load — receive page with reusable QR via ?qrId= (regression: resume flow)', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		buildReusableUrlMock.mockImplementation((id: string) => `http://localhost/send/${id}`);
	});

	describe('Given an active reusable payment request loaded via ?qrId=', () => {
		beforeEach(() => {
			getPendingItemByIdMock.mockResolvedValue({
				id: QR_ID,
				direction: 'receive',
				status: 'active',
				reusable: true,
				amount: null,
				description: null,
				paymentCount: 3,
				expiresAt: null,
				isExpired: false
			});
		});

		it('When load is called with ?qrId=<id> → returns resumeQr with isReusable=true', async () => {
			const result = await load(makeLoadEvent(QR_ID));

			if (!result) throw new Error('load returned void unexpectedly');
			expect(result.resumeQr).not.toBeNull();
			expect(result.resumeQr?.isReusable).toBe(true);
		});

		it('When load is called with ?qrId=<id> → resumeQr.qrUrl uses buildReusableUrl', async () => {
			const result = await load(makeLoadEvent(QR_ID));

			if (!result) throw new Error('load returned void unexpectedly');
			expect(result.resumeQr?.qrUrl).toBe(`http://localhost/send/${QR_ID}`);
		});

		it('When load is called with ?qrId=<id> → resumeQr.paymentCount matches DB value', async () => {
			const result = await load(makeLoadEvent(QR_ID));

			if (!result) throw new Error('load returned void unexpectedly');
			expect(result.resumeQr?.paymentCount).toBe(3);
		});

		it('When load is called with ?qrId=<id> → resumeQr.expiresAt is null (reusable QRs never expire)', async () => {
			const result = await load(makeLoadEvent(QR_ID));

			if (!result) throw new Error('load returned void unexpectedly');
			expect(result.resumeQr?.expiresAt).toBeNull();
		});
	});

	describe('Given no qrId in the URL', () => {
		it('When load is called without ?qrId= → returns resumeQr as null', async () => {
			const result = await load(makeLoadEvent());

			if (!result) throw new Error('load returned void unexpectedly');
			expect(result.resumeQr).toBeNull();
			expect(getPendingItemByIdMock).not.toHaveBeenCalled();
		});
	});
});

describe('createQr — amount validation (non-reusable: amount required)', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		dbInsertMock.mockReturnValue({ values: insertValuesFn });
		insertValuesFn.mockResolvedValue(undefined);
	});

	describe.each([
		['exponential notation', '1e9'],
		['Infinity', 'Infinity'],
		['trailing garbage', '10abc'],
		['negative', '-1'],
		['zero', '0'],
		['too many decimal places', '1.234'],
		['above the sanity bound', '1000000.01'],
		['empty string', ''],
		['missing field', null]
	])('Given amount is %s (%j)', (_label, amountValue) => {
		test('When createQr is submitted → rejects with a 400 and does not write anything', async () => {
			const result = await actions.createQr(makeCreateQrEvent(amountValue, false));

			expect(result).toMatchObject({ status: 400 });
			expect(dbInsertMock).not.toHaveBeenCalled();
		});
	});

	test('Given a valid amount, When createQr is submitted → inserts with the parsed minor-unit amount', async () => {
		await actions.createQr(makeCreateQrEvent('10.50', false));

		expect(insertValuesFn).toHaveBeenCalledWith(expect.objectContaining({ amount: 1050 }));
	});
});

describe('createQr — amount validation (reusable: amount optional)', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		dbInsertMock.mockReturnValue({ values: insertValuesFn });
		insertValuesFn.mockResolvedValue(undefined);
	});

	test('Given no amount and reusable=on, When createQr is submitted → accepts an open-amount request', async () => {
		const result = await actions.createQr(makeCreateQrEvent(null, true));

		expect(insertValuesFn).toHaveBeenCalledWith(expect.objectContaining({ amount: null }));
		expect(result).toMatchObject({ isReusable: true });
	});

	test('Given an invalid amount and reusable=on, When createQr is submitted → still rejects with a 400', async () => {
		const result = await actions.createQr(makeCreateQrEvent('1e9', true));

		expect(result).toMatchObject({ status: 400 });
		expect(dbInsertMock).not.toHaveBeenCalled();
	});
});

describe('createQr — expiry preset validation', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		dbInsertMock.mockReturnValue({ values: insertValuesFn });
		insertValuesFn.mockResolvedValue(undefined);
	});

	test('Given an unknown expiry preset key, When createQr is submitted → rejects with a 400 and does not write anything', async () => {
		const result = await actions.createQr(makeCreateQrEvent('10.50', false, 'bogus'));

		expect(result).toMatchObject({ status: 400 });
		expect(dbInsertMock).not.toHaveBeenCalled();
	});

	test('Given "never" on a non-reusable QR, When createQr is submitted → rejects with a 400 (never is reusable-only)', async () => {
		const result = await actions.createQr(makeCreateQrEvent('10.50', false, 'never'));

		expect(result).toMatchObject({ status: 400 });
		expect(dbInsertMock).not.toHaveBeenCalled();
	});

	test('Given "never" on a reusable QR, When createQr is submitted → inserts with a null expiresAt', async () => {
		await actions.createQr(makeCreateQrEvent(null, true, 'never'));

		expect(insertValuesFn).toHaveBeenCalledWith(expect.objectContaining({ expiresAt: null }));
	});

	test('Given the "1h" preset on a reusable QR, When createQr is submitted → inserts with an expiresAt ~1 hour out', async () => {
		const before = Date.now();
		await actions.createQr(makeCreateQrEvent(null, true, '1h'));
		const after = Date.now();

		const inserted = insertValuesFn.mock.calls[0][0] as { expiresAt: Date };
		const delta = inserted.expiresAt.getTime() - before;
		expect(delta).toBeGreaterThanOrEqual(3600_000 - (after - before));
		expect(delta).toBeLessThanOrEqual(3600_000 + (after - before) + 1000);
	});

	test('Given no expiry preset submitted, When createQr is submitted → falls back to the operator default (qrTtlSeconds for a one-time QR)', async () => {
		const before = Date.now();
		await actions.createQr(makeCreateQrEvent('10.50', false));

		const inserted = insertValuesFn.mock.calls[0][0] as { expiresAt: Date };
		// Mocked config.qrTtlSeconds is 300.
		expect(inserted.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 300_000 - 1000);
		expect(inserted.expiresAt.getTime()).toBeLessThanOrEqual(before + 300_000 + 1000);
	});
});
