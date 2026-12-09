import { test, expect } from '@playwright/test';
import { E2E_BASE_URL } from './config.js';

// Related to GHSA-pfhg-q3qv-9q6r (a client-side `use:enhance` open redirect on
// catch-all routes, fixed in SvelteKit 3). The app has no catch-all route, so
// `//` paths simply 404; the `//` guard removed from hooks.server.ts was
// defence in depth. This spec pins "no off-origin redirect or content for `//`
// paths", not the framework fix itself.
//
// Paths are joined onto the absolute base URL: passing `//evil.com/x` to
// Playwright with a baseURL would resolve it as a protocol-relative URL to
// evil.com and never reach the server under test.

const EVIL_PATHS = [
	'//evil.com/x',
	'//evil.com',
	'/%2F%2Fevil.com',
	'/%2f%2fevil.com/x',
	// Playwright's URL parsing normalises `\` to `/`, so this duplicates `//evil.com`.
	'/\\evil.com',
	'/%5C%5Cevil.com',
	'///evil.com'
];

const baseOrigin = new URL(E2E_BASE_URL).origin;

test.describe('protocol-relative paths (GHSA-pfhg-q3qv-9q6r)', () => {
	for (const path of EVIL_PATHS) {
		test(`GET ${path} serves no off-site content and never redirects off-origin`, async ({
			request
		}) => {
			const response = await request.get(`${E2E_BASE_URL}${path}`, { maxRedirects: 0 });

			// Nothing fetched from another origin may come back as a success.
			expect(response.status()).toBeGreaterThanOrEqual(300);
			expect(response.status()).not.toBeGreaterThanOrEqual(500);

			const location = response.headers()['location'];
			if (location) {
				expect(new URL(location, `${baseOrigin}/`).origin).toBe(baseOrigin);
			}
			expect(await response.text()).not.toContain('evil.com');
		});
	}

	test('an unauthenticated enhanced form submission redirects only to a same-origin location', async ({
		request
	}) => {
		const response = await request.post(`${E2E_BASE_URL}/send?/createQr`, {
			headers: {
				accept: 'application/json',
				'x-sveltekit-action': 'true',
				origin: baseOrigin
			},
			form: { a: 'b' },
			maxRedirects: 0
		});

		expect(response.status()).toBe(200);
		const result = await response.json();
		expect(result).toMatchObject({ type: 'redirect', status: 303 });
		expect(new URL(result.location, `${baseOrigin}/`).origin).toBe(baseOrigin);
	});
});
