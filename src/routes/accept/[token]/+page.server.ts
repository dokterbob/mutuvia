// SPDX-License-Identifier: AGPL-3.0-or-later

import { redirect, fail, error } from '@sveltejs/kit';
import { db } from '#lib/server/db.js';
import { paymentRequests } from '#lib/server/schema.js';
import { eq, and } from 'drizzle-orm';
import { getBalance } from '#lib/server/balance.js';
import { settleOneTimeAccept } from '#lib/server/payment-requests.js';
import { formatAmount } from '#lib/server/currency.js';
import { isExpired } from '#lib/server/qr-expiry.js';
import {
	setQrReturnCookies,
	readAcceptIntent,
	clearAcceptIntent,
	type AcceptIntentMode
} from '#lib/server/qr-return.js';
import { setAcceptFlash } from '#lib/server/accept-flash.js';
import { emit } from '#lib/server/sse-registry.js';
import { sendPushToUser } from '#lib/server/push-sender.js';
import type { PageServerLoad, Actions } from './$types';

export const load: PageServerLoad = async ({ params, locals, cookies }) => {
	const signedIn = !!(locals.session && locals.appUser);

	// Set by startFastTrack / startFullOnboarding before a signed-out visitor
	// went off to sign in. Read once, by the signed-in user it was meant for:
	// clearing it in this same response is what makes the auto-accept below
	// fire at most once.
	const intent = signedIn ? readAcceptIntent(cookies, params.token) : null;
	if (intent) clearAcceptIntent(cookies);

	const [qr] = await db
		.select()
		.from(paymentRequests)
		.where(eq(paymentRequests.id, params.token))
		.limit(1);
	if (!qr) {
		return {
			expired: true,
			expiredDuringOnboarding: false,
			error: 'This link has expired or is invalid.'
		};
	}

	if (qr.reusable) {
		redirect(307, `/send/${qr.id}`);
	}

	if (qr.status !== 'active' || isExpired(qr.expiresAt)) {
		return {
			expired: true,
			// The user set out to accept this QR, signed in, and came back to find
			// it expired / used / cancelled meanwhile — tell them so, by name,
			// rather than showing a generic "invalid link".
			expiredDuringOnboarding: intent !== null,
			initiatorName: intent !== null ? qr.initiatorName : null,
			error: 'This link has expired or is invalid.'
		};
	}

	if (!locals.session || !locals.appUser) {
		return {
			expired: false,
			needsAuth: true,
			qrId: qr.id,
			direction: qr.direction,
			amount: qr.amount,
			formattedAmount: formatAmount(qr.amount ?? 0),
			note: qr.description,
			initiatorName: qr.initiatorName,
			token: params.token
		};
	}

	// Prevent self-acceptance (locals.appUser is narrowed to non-null by the check above).
	// Typically the creator signing in from their own link on another device:
	// say plainly that nothing happened, rather than "expired".
	if (locals.appUser.id === qr.initiatingUserId) {
		return {
			expired: false,
			selfAccept: true,
			initiatorName: qr.initiatorName
		};
	}

	// The initiator's total balance is shown on this page only, only while the
	// visitor is deciding whether to accept money FROM the initiator (direction
	// 'send' — the initiator is sending), and only until accepted. It must never
	// be computed (let alone returned) for 'receive' QRs, where the visitor would
	// be the one paying — nor anywhere else in the app.
	const initiatorBalance =
		qr.direction === 'send' ? formatAmount(await getBalance(qr.initiatingUserId)) : null;

	return {
		expired: false,
		needsAuth: false,
		qrId: qr.id,
		direction: qr.direction,
		amount: qr.amount,
		formattedAmount: formatAmount(qr.amount ?? 0),
		note: qr.description,
		initiatorName: qr.initiatorName,
		initiatorBalance,
		token: params.token,
		viewerName: locals.appUser.displayName,
		// Back from signing in to accept this QR ("Last step" resume state).
		resumed: intent !== null,
		// Incoming credit is accepted automatically after a fast-track sign-in —
		// that's what its "Accept … from …" button promised. The page submits
		// the ordinary ?/accept form itself (client-side, enhanced POST), so
		// there is still one settlement path and no state-changing GET. Paying
		// (direction 'receive') always waits for an explicit "Pay", and "How it
		// works" (mode 'full') never auto-accepts: its label promises nothing.
		autoAccept: intent === 'fast' && qr.direction === 'send'
	};
};

async function startOnboarding(
	cookies: import('@sveltejs/kit').Cookies,
	token: string,
	mode: AcceptIntentMode
) {
	const [qr] = await db
		.select({ expiresAt: paymentRequests.expiresAt })
		.from(paymentRequests)
		.where(eq(paymentRequests.id, token))
		.limit(1);
	setQrReturnCookies(cookies, {
		returnTo: `/accept/${token}`,
		expiresAt: qr?.expiresAt ?? null,
		skipIntros: mode === 'fast',
		acceptIntent: { token, mode }
	});
}

export const actions: Actions = {
	startFastTrack: async ({ params, cookies }) => {
		await startOnboarding(cookies, params.token, 'fast');
		redirect(307, '/onboarding/phone');
	},

	startFullOnboarding: async ({ params, cookies }) => {
		await startOnboarding(cookies, params.token, 'full');
		redirect(307, '/onboarding');
	},

	accept: async ({ request, locals, params, cookies }) => {
		if (!locals.session || !locals.appUser) {
			error(401, 'Not authenticated');
		}

		const data = await request.formData();
		const qrId = data.get('qrId') as string;

		if (!qrId || qrId !== params.token) {
			return fail(400, { error: 'Invalid QR ID.' });
		}

		const [qr] = await db
			.select()
			.from(paymentRequests)
			.where(eq(paymentRequests.id, qrId))
			.limit(1);
		if (!qr) {
			return fail(400, { error: 'This QR code has expired or already been used.' });
		}

		if (qr.reusable) {
			redirect(303, `/send/${qr.id}`);
		}

		if (qr.status !== 'active' || isExpired(qr.expiresAt)) {
			return fail(400, { error: 'This QR code has expired or already been used.' });
		}

		if (locals.appUser.id === qr.initiatingUserId) {
			return fail(400, { error: 'You cannot accept your own QR code.' });
		}

		// Atomic settlement: claims the QR (status='active' AND reusable=false AND
		// not expired), inserts the ledger row, and upserts the connection — all in
		// one DB transaction. Returns ok:false without writing anything if the claim
		// lost a race (concurrent accept, or a decline/cancel that landed first).
		const result = await settleOneTimeAccept(qr.id, locals.appUser.id);

		if (!result.ok) {
			return fail(result.status, { error: result.error });
		}

		// Notify both parties. Data prep uses individual fallbacks so a formatting
		// or look-up failure can never silently prevent the emit() calls.
		const acceptingUser = locals.appUser;

		// formatAmount never throws — it falls back to a locale-independent string
		// when Paraglide's AsyncLocalStorage context is unavailable.
		const formattedAmt = formatAmount(qr.amount ?? 0);
		const initiatorName = qr.initiatorName;

		const eventId = crypto.randomUUID();
		const completedForInitiator = {
			type: 'qr_completed' as const,
			id: eventId,
			qrId: qr.id,
			otherName: acceptingUser.displayName,
			formattedAmount: formattedAmt
		};
		const completedForAcceptor = {
			type: 'qr_completed' as const,
			id: crypto.randomUUID(),
			qrId: qr.id,
			otherName: initiatorName,
			formattedAmount: formattedAmt
		};

		// SSE: push to any open tabs for both users.
		emit(qr.initiatingUserId, completedForInitiator);
		emit(acceptingUser.id, completedForAcceptor);

		// Push: only needed for the initiator (acceptor is present, SW will postMessage instead).
		sendPushToUser(qr.initiatingUserId, completedForInitiator).catch((err) => {
			console.error('Push notification failed for QR acceptance:', err);
		});

		// Confirm on Home ("€5 from Alice added to your balance"): the acceptor's
		// own SSE stream isn't open on this page, so the qr_completed event above
		// can't do it.
		setAcceptFlash(cookies, {
			direction: qr.direction,
			name: initiatorName,
			amount: formattedAmt
		});

		redirect(307, '/home');
	},

	decline: async ({ request, locals, params }) => {
		// A one-time link is bearer cash: any logged-in app user holding it other
		// than the initiator may decline it. An unauthenticated visitor cannot —
		// they have no account to attribute the decline to, and no stake in the
		// request — so they must sign in first (the UI doesn't offer this action
		// to them at all; this guard also covers a direct POST).
		if (!locals.session || !locals.appUser) {
			error(401, 'Not authenticated');
		}

		const data = await request.formData();
		const qrId = data.get('qrId') as string;

		if (!qrId || qrId !== params.token) {
			return fail(400, { error: 'Invalid QR ID.' });
		}

		const [qr] = await db
			.select({
				initiatingUserId: paymentRequests.initiatingUserId,
				reusable: paymentRequests.reusable
			})
			.from(paymentRequests)
			.where(eq(paymentRequests.id, qrId))
			.limit(1);

		if (qr?.reusable) {
			redirect(303, `/send/${qrId}`);
		}

		// The initiator can't decline their own request — they cancel it instead
		// (see the receive page's `cancel` action). The UI never shows this form to
		// the initiator (their own one-time link loads as "expired"), so this only
		// guards against a direct POST.
		if (qr && qr.initiatingUserId === locals.appUser.id) {
			return fail(400, { error: 'You cannot decline your own QR code.' });
		}

		await db
			.update(paymentRequests)
			.set({ status: 'declined' })
			.where(
				and(
					eq(paymentRequests.id, qrId),
					eq(paymentRequests.status, 'active'),
					eq(paymentRequests.reusable, false)
				)
			);

		if (qr) {
			const [updated] = await db
				.select({ status: paymentRequests.status })
				.from(paymentRequests)
				.where(eq(paymentRequests.id, qrId))
				.limit(1);
			if (updated?.status === 'declined') {
				const declinedEvent = { type: 'qr_declined' as const, id: crypto.randomUUID(), qrId };
				emit(qr.initiatingUserId, declinedEvent);
				sendPushToUser(qr.initiatingUserId, declinedEvent).catch((err) => {
					console.error('Push notification failed for QR decline:', err);
				});
			}
		}

		redirect(307, '/home');
	}
};
