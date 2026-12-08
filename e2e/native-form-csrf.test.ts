// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Regression test: native (non-`use:enhance`) form POSTs must carry a real
 * same-origin `Origin` header, or SvelteKit 3's CSRF check answers 403.
 *
 * The only such form in the app is Home's "Resume" button for a paused QR
 * (POST /receive?/resume). Under `Referrer-Policy: no-referrer` browsers
 * serialise a form navigation's Origin as `null` (verified: it was 403).
 */

import { test, expect, goto, createReusablePaymentRequest } from './test-utils.js';
import { sqlite } from './auth.js';

test.describe('Native form POST CSRF', () => {
	test('Given a paused QR, when Resume is clicked on Home, then the POST carries a same-origin Origin and the QR is resumed', async ({
		withAuth
	}) => {
		const { context, appUserId } = await withAuth({ displayName: 'Resumer' });
		const { id } = await createReusablePaymentRequest(appUserId, 'Resumer', { amount: 700 });
		sqlite.prepare(`UPDATE payment_requests SET status = 'paused' WHERE id = ?`).run(id);

		const page = await context.newPage();
		const posts: { url: string; origin: string | undefined }[] = [];
		page.on('request', (req) => {
			if (req.method() === 'POST') {
				posts.push({ url: req.url(), origin: req.headers()['origin'] });
			}
		});

		await goto(page, '/home');
		const responsePromise = page.waitForResponse((r) => r.url().includes('/receive?/resume'));
		await page.getByRole('button', { name: 'Resume', exact: true }).click();
		const response = await responsePromise;
		expect(response.status()).not.toBe(403);

		await page.waitForURL(/\/receive\?qrId=/, { timeout: 10_000 });

		const resumePost = posts.find((p) => p.url.includes('/receive?/resume'));
		expect(resumePost, 'resume POST was sent').toBeDefined();
		expect(resumePost!.origin, 'Origin header on the native form POST').toBe(
			new URL(page.url()).origin
		);

		const row = sqlite
			.prepare<{ status: string }, [string]>(`SELECT status FROM payment_requests WHERE id = ?`)
			.get(id);
		expect(row?.status).toBe('active');
	});
});
