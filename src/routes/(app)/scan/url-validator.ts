// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * True when `goto()` rejected because the path doesn't resolve to a route in
 * the app (SvelteKit 3's `navigation_route_missing`). Dev builds throw a full
 * diagnostic whose text starts with the code; production builds throw only
 * `https://svelte.dev/e/kit/navigation_route_missing`. Both contain the code.
 * Cancelled/aborted navigations reject with other messages
 * ('navigation cancelled' / 'navigation aborted') and are not route misses.
 */
export function isRouteMissingError(err: unknown): boolean {
	return err instanceof Error && err.message.includes('navigation_route_missing');
}

/**
 * Validates a QR scan result and returns the app-relative pathname to navigate to,
 * or null if the scanned data is not a recognised payment URL.
 *
 * Accepts both single-use /accept/[token] and reusable /send/[id] paths.
 */
export function parsePaymentUrl(data: string): string | null {
	try {
		const url = new URL(data);
		const acceptMatch = url.pathname.match(/^\/accept\/([^/]+)$/);
		if (acceptMatch && /^[A-Za-z0-9\-_.]+$/.test(acceptMatch[1])) {
			return url.pathname;
		}
		const sendMatch = url.pathname.match(/^\/send\/([^/]+)$/);
		if (sendMatch && /^[A-Za-z0-9-]+$/.test(sendMatch[1])) {
			return url.pathname;
		}
	} catch {
		// Not a URL
	}
	return null;
}
