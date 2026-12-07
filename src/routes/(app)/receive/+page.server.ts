// SPDX-License-Identifier: AGPL-3.0-or-later

import { redirect, fail } from '@sveltejs/kit';
import { db } from '#lib/server/db.js';
import { paymentRequests } from '#lib/server/schema.js';
import { eq, and } from 'drizzle-orm';
import { buildPaymentRequestUrl, buildReusableUrl } from '#lib/server/qr.js';
import { config } from '#lib/config.js';
import { currencyFractionDigits } from '#lib/server/currency.js';
import { parseAmount } from '#lib/server/amount.js';
import {
	getPendingItemById,
	pausePaymentRequest,
	resumePaymentRequest,
	archivePaymentRequest
} from '#lib/server/payment-requests.js';
import { getExpiryOptions, resolveExpiryPreset } from '#lib/server/qr-expiry.js';
import { shareText } from '#lib/server/share-text.js';
import type { PageServerLoad, Actions } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
	const appUser = locals.appUser!;

	const resumeQrId = url.searchParams.get('qrId');
	let resumeQr: {
		qrUrl: string;
		qrId: string;
		expiresAt: string | null;
		isExpired: boolean;
		isReusable: boolean;
		paymentCount?: number;
		shareDescription?: string;
	} | null = null;

	if (resumeQrId) {
		const item = await getPendingItemById(resumeQrId, appUser.id);
		if (item && item.direction === 'receive' && item.status === 'active') {
			if (item.reusable && item.isExpired) {
				// A reusable QR with a real expiry (see PR #137) can expire while
				// still `status: 'active'` in the DB — treat it as expired here too
				// rather than handing back a live qrUrl.
				resumeQr = {
					qrUrl: '',
					qrId: item.id,
					expiresAt: item.expiresAt?.toISOString() ?? '',
					isExpired: true,
					isReusable: true
				};
			} else if (item.reusable) {
				resumeQr = {
					qrUrl: buildReusableUrl(item.id),
					qrId: item.id,
					expiresAt: item.expiresAt?.toISOString() ?? null,
					isExpired: false,
					isReusable: true,
					paymentCount: item.paymentCount ?? 0,
					shareDescription:
						item.amount === null ? item.note || undefined : shareText(item.amount, item.note)
				};
			} else if (item.isExpired) {
				resumeQr = {
					qrUrl: '',
					qrId: item.id,
					expiresAt: item.expiresAt?.toISOString() ?? '',
					isExpired: true,
					isReusable: false
				};
			} else {
				resumeQr = {
					qrUrl: buildPaymentRequestUrl(item.id),
					qrId: item.id,
					expiresAt: item.expiresAt?.toISOString() ?? '',
					isExpired: false,
					isReusable: false,
					shareDescription: shareText(item.amount ?? 0, item.note)
				};
			}
		}
	}

	return {
		appName: config.appName,
		unitCode: config.unitCode,
		qrTtlSeconds: config.qrTtlSeconds,
		// Both expiry preset lists (one-time vs. reusable) up front, so toggling
		// the "reusable" checkbox client-side doesn't need a round trip.
		expiryOptionsOneTime: getExpiryOptions(false),
		expiryOptionsReusable: getExpiryOptions(true),
		resumeQr
	};
};

export const actions: Actions = {
	createQr: async ({ request, locals }) => {
		const userId = locals.appUser!.id;
		const displayName = locals.appUser!.displayName;
		const data = await request.formData();

		const amountStr = data.get('amount');
		const note = (data.get('note') as string)?.trim().slice(0, 120) || null;
		const reusable = data.get('reusable') === 'on';
		const dp = currencyFractionDigits();

		let amount: number | null = null;

		if (typeof amountStr === 'string' && amountStr.trim() !== '') {
			amount = parseAmount(amountStr, dp);
			if (amount === null) {
				return fail(400, { error: 'Enter a valid amount.' });
			}
		} else if (!reusable) {
			return fail(400, { error: 'Enter a valid amount.' });
		}

		// A preset KEY only (e.g. "1d", "never") — never a raw number of
		// seconds. Rejects an unknown key, "never" on a one-time QR, and a
		// preset above QR_MAX_TTL_SECONDS with a form failure; a missing field
		// falls back to the operator's configured default.
		const expiry = resolveExpiryPreset(data.get('expiryPreset'), reusable);
		if (!expiry.ok) {
			return fail(400, { error: expiry.error });
		}

		const now = new Date();
		const qrId = crypto.randomUUID();

		if (reusable) {
			await db.insert(paymentRequests).values({
				id: qrId,
				initiatingUserId: userId,
				direction: 'receive',
				amount,
				description: note,
				initiatorName: displayName,
				reusable: true,
				createdAt: now,
				updatedAt: now,
				expiresAt: expiry.expiresAt,
				status: 'active'
			});

			const shareDesc = amount === null ? note || null : shareText(amount, note);

			return {
				qrUrl: buildReusableUrl(qrId),
				qrId,
				expiresAt: expiry.expiresAt?.toISOString() ?? null,
				isReusable: true,
				paymentCount: 0,
				shareDescription: shareDesc
			};
		} else {
			await db.insert(paymentRequests).values({
				id: qrId,
				initiatingUserId: userId,
				direction: 'receive',
				amount,
				description: note,
				initiatorName: displayName,
				reusable: false,
				createdAt: now,
				updatedAt: now,
				expiresAt: expiry.expiresAt,
				status: 'active'
			});

			return {
				qrUrl: buildPaymentRequestUrl(qrId),
				qrId,
				expiresAt: expiry.expiresAt?.toISOString() ?? null,
				isReusable: false,
				shareDescription: shareText(amount ?? 0, note)
			};
		}
	},

	cancel: async ({ request, locals }) => {
		const data = await request.formData();
		const qrId = data.get('qrId') as string;
		if (qrId) {
			await db
				.update(paymentRequests)
				.set({ status: 'declined' })
				.where(
					and(
						eq(paymentRequests.id, qrId),
						eq(paymentRequests.initiatingUserId, locals.appUser!.id),
						eq(paymentRequests.reusable, false),
						eq(paymentRequests.status, 'active')
					)
				);
		}
		redirect(307, '/home');
	},

	pause: async ({ request, locals }) => {
		const data = await request.formData();
		const qrId = data.get('qrId') as string;
		if (qrId) await pausePaymentRequest(qrId, locals.appUser!.id);
		redirect(307, '/home');
	},

	resume: async ({ request, locals }) => {
		const data = await request.formData();
		const qrId = data.get('qrId') as string;
		if (qrId) await resumePaymentRequest(qrId, locals.appUser!.id);
		redirect(303, `/receive?qrId=${qrId}`);
	},

	archive: async ({ request, locals }) => {
		const data = await request.formData();
		const qrId = data.get('qrId') as string;
		if (qrId) await archivePaymentRequest(qrId, locals.appUser!.id);
		redirect(307, '/home');
	}
};
