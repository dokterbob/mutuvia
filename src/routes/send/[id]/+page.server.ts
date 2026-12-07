// SPDX-License-Identifier: AGPL-3.0-or-later

import { error, fail, redirect } from '@sveltejs/kit';
import { db } from '#lib/server/db.js';
import { paymentRequests } from '#lib/server/schema.js';
import { eq } from 'drizzle-orm';
import { formatAmount, currencyFractionDigits } from '#lib/server/currency.js';
import { getBalance } from '#lib/server/balance.js';
import { settleReusable } from '#lib/server/payment-requests.js';
import { emit } from '#lib/server/sse-registry.js';
import { sendPushToUser } from '#lib/server/push-sender.js';
import { config } from '#lib/config.js';
import { parseAmount, parseStoredAmount } from '#lib/server/amount.js';
import { isExpired } from '#lib/server/qr-expiry.js';
import { setQrReturnCookies, qrCookieOptions, QR_AMOUNT_COOKIE } from '#lib/server/qr-return.js';
import type { PageServerLoad, Actions } from './$types';

export const load: PageServerLoad = async ({ params, locals, cookies }) => {
	const [qr] = await db
		.select()
		.from(paymentRequests)
		.where(eq(paymentRequests.id, params.id))
		.limit(1);

	if (!qr) {
		error(404, 'Not found');
	}

	if (qr.status === 'paused') {
		return { paused: true, initiatorName: qr.initiatorName };
	}

	if (qr.status !== 'active') {
		return { expired: true, error: 'This QR is no longer active.' };
	}

	if (isExpired(qr.expiresAt)) {
		return { expired: true, error: 'This QR has expired.' };
	}

	if (!qr.reusable) error(404, 'Not found');

	if (!locals.session || !locals.appUser) {
		const prefilledAmount = parseStoredAmount(cookies.get(QR_AMOUNT_COOKIE));
		return {
			needsAuth: true,
			qrId: qr.id,
			initiatorName: qr.initiatorName,
			description: qr.description,
			amount: qr.amount,
			formattedAmount: qr.amount ? formatAmount(qr.amount) : null,
			prefilledAmount,
			unitCode: config.unitCode
		};
	}

	if (locals.appUser.id === qr.initiatingUserId) {
		return { selfSend: true, initiatorName: qr.initiatorName };
	}

	const scannerBalance = await getBalance(locals.appUser.id);
	const cookieAmount = cookies.get(QR_AMOUNT_COOKIE);
	const prefilledAmount = parseStoredAmount(cookieAmount);
	if (cookieAmount) cookies.delete(QR_AMOUNT_COOKIE, qrCookieOptions());
	return {
		qrId: qr.id,
		initiatorName: qr.initiatorName,
		description: qr.description,
		amount: qr.amount,
		formattedAmount: qr.amount ? formatAmount(qr.amount) : null,
		prefilledAmount,
		scannerBalance,
		formattedScannerBalance: formatAmount(scannerBalance),
		needsAuth: false,
		selfSend: false,
		paused: false,
		expired: false,
		unitCode: config.unitCode
	};
};

async function setSendReturnCookies(
	cookies: import('@sveltejs/kit').Cookies,
	id: string,
	amount: number | null,
	skipIntros: boolean
) {
	const [qr] = await db
		.select({ expiresAt: paymentRequests.expiresAt })
		.from(paymentRequests)
		.where(eq(paymentRequests.id, id))
		.limit(1);
	setQrReturnCookies(cookies, {
		returnTo: `/send/${id}`,
		expiresAt: qr?.expiresAt ?? null,
		skipIntros,
		amount
	});
}

export const actions: Actions = {
	startFastTrack: async ({ params, cookies, request }) => {
		const data = await request.formData();
		const dp = currencyFractionDigits();
		const amountInt = parseAmount(data.get('amount'), dp);
		await setSendReturnCookies(cookies, params.id, amountInt, true);
		redirect(307, '/onboarding/phone');
	},

	startFullOnboarding: async ({ params, cookies, request }) => {
		const data = await request.formData();
		const dp = currencyFractionDigits();
		const amountInt = parseAmount(data.get('amount'), dp);
		await setSendReturnCookies(cookies, params.id, amountInt, false);
		redirect(307, '/onboarding');
	},

	send: async ({ params, request, locals, cookies }) => {
		if (!locals.session || !locals.appUser) error(401, 'Not authenticated');

		const data = await request.formData();
		const dp = currencyFractionDigits();
		const amount = parseAmount(data.get('amount'), dp);

		if (amount === null) {
			cookies.delete(QR_AMOUNT_COOKIE, qrCookieOptions());
			return fail(400, { error: 'Enter a valid amount.' });
		}

		const result = await settleReusable(params.id, locals.appUser.id, amount);

		if (!result.ok) {
			return fail(result.status, { error: result.error });
		}

		const [qr] = await db
			.select()
			.from(paymentRequests)
			.where(eq(paymentRequests.id, params.id))
			.limit(1);

		if (qr) {
			const formattedAmt = formatAmount(amount);
			const event = {
				type: 'reusable_payment' as const,
				id: crypto.randomUUID(),
				paymentRequestId: qr.id,
				senderName: locals.appUser.displayName,
				formattedAmount: formattedAmt,
				description: qr.description
			};
			emit(qr.initiatingUserId, event);
			sendPushToUser(qr.initiatingUserId, event).catch((err) => {
				console.error('Push notification failed for reusable payment:', err);
			});
		}

		cookies.delete(QR_AMOUNT_COOKIE, qrCookieOptions());

		return {
			success: true,
			formattedAmount: formatAmount(amount),
			initiatorName: qr?.initiatorName ?? ''
		};
	}
};
