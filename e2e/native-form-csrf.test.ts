// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Regression test: native (non-`use:enhance`) form POSTs must carry a real
 * same-origin `Origin` header, or SvelteKit 3's CSRF check answers 403.
 *
 * The only such form in the app is Home's "Resume" button for a paused QR
 * (POST /receive?/resume). Under `Referrer-Policy: no-referrer` browsers
 * serialise a form navigation's Origin as `null` (verified: it was 403).
 */

import { test, expect, goto, createReusablePaymentRequest, createPendingQr } from './test-utils.js';
import { sqlite } from './auth.js';

test.describe('Native form POST CSRF', () => {
	test('Given a paused QR, when Resume is clicked on Home, then the POST carries a same-origin Origin and the QR is resumed', async ({
		withAuth
	}) => {
		const { context, appUserId } = await withAuth({ displayName: 'Resumer' });
		const { id } = await createReusablePaymentRequest(appUserId, 'Resumer', { amount: 700 });
		sqlite.prepare(`UPDATE payment_requests SET status = 'paused' WHERE id = ?`).run(id);

		const page = await context.newPage();
		// allHeaders() (not headers()) — the latter omits browser-added security headers.
		const posts: Promise<{ url: string; origin: string | undefined }>[] = [];
		page.on('request', (req) => {
			if (req.method() === 'POST') {
				posts.push(req.allHeaders().then((h) => ({ url: req.url(), origin: h['origin'] })));
			}
		});

		await goto(page, '/home');
		const responsePromise = page.waitForResponse((r) => r.url().includes('/receive?/resume'));
		await page.getByRole('button', { name: 'Resume', exact: true }).click();
		const response = await responsePromise;
		expect(response.status()).not.toBe(403);

		await page.waitForURL(/\/receive\?qrId=/, { timeout: 10_000 });

		const resumePost = (await Promise.all(posts)).find((p) => p.url.includes('/receive?/resume'));
		expect(resumePost, 'resume POST was sent').toBeDefined();
		expect(resumePost!.origin, 'Origin header on the native form POST').toBe(
			new URL(page.url()).origin
		);

		const row = sqlite
			.prepare<{ status: string }, [string]>(`SELECT status FROM payment_requests WHERE id = ?`)
			.get(id);
		expect(row?.status).toBe('active');
	});

	test('Given an /accept/<id> page, when it loads same-origin subresources, then their Referer is the bare origin without path or query', async ({
		withAuth
	}) => {
		const { context, appUserId } = await withAuth({ displayName: 'Referer Tester' });
		const { token } = await createPendingQr(appUserId, 'Referer Tester');

		const page = await context.newPage();
		const referers: Promise<{ url: string; type: string; referer: string | undefined }>[] = [];
		page.on('request', (req) => {
			if (req.resourceType() === 'document') return;
			referers.push(
				req.allHeaders().then((h) => ({
					url: req.url(),
					type: req.resourceType(),
					referer: h['referer']
				}))
			);
		});

		await goto(page, `/accept/${token}`);
		await page.evaluate(() => fetch('/favicon.svg'));

		const origin = new URL(page.url()).origin;
		const seen = (await Promise.all(referers)).filter((r) => r.url.startsWith(origin));
		expect(seen.length).toBeGreaterThan(0);
		const withReferer = seen.filter((r) => r.referer !== undefined);
		// Requests the page itself initiates carry the bare origin ...
		const fromPage = withReferer.filter((r) => !r.referer!.includes('/_app/'));
		expect(fromPage.length, 'same-origin subresources initiated by the page').toBeGreaterThan(0);
		for (const r of fromPage) {
			expect(r.referer, `Referer of ${r.url}`).toBe(`${origin}/`);
		}
		// ... and nothing, including requests initiated by stylesheets/modules
		// (whose Referer is the asset's own URL), ever leaks the payment link.
		for (const r of withReferer) {
			expect(r.referer, `Referer of ${r.url}`).not.toContain(token);
			expect(r.referer, `Referer of ${r.url}`).not.toContain('/accept/');
		}
	});
});
