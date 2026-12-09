// SPDX-License-Identifier: AGPL-3.0-or-later

import { isIP } from 'node:net';
import type { RequestEvent } from '@sveltejs/kit';
import { config } from '#lib/config.js';

/**
 * Returns a copy of `event` whose `request` carries a trustworthy client IP under
 * `config.trustedIpHeader` — the header Better Auth is configured to read
 * for rate-limit bucketing (`advanced.ipAddress.ipAddressHeaders` in
 * auth.ts). Always strips any client-supplied value of that same header
 * first, then sets it from SvelteKit's own `event.getClientAddress()` —
 * so a client can never choose its own rate-limit bucket, and limiting is
 * never silently skipped for lack of a determinable IP (Better Auth's own
 * IP lookup, node_modules/better-auth/dist/utils/get-request-ip.mjs, returns
 * `null` — and skips rate limiting entirely — when the configured header is
 * absent or invalid).
 *
 * `event.getClientAddress()` is only as trustworthy as `ADDRESS_HEADER` /
 * `XFF_DEPTH` (@sveltejs/adapter-bun's own env vars) make it when behind a
 * reverse proxy — see README's "Reverse proxy / client IP" section and the
 * startup warning in `validateConfig()`.
 *
 * SvelteKit 3 types `event.request` as read-only, so rather than assigning to
 * it this returns a derived event (`{ ...event, request }`) that the caller
 * must use for everything downstream — including `resolve(event)`, which is
 * how load functions, actions and endpoints see the trusted header too. All
 * other event members (`locals`, `cookies`, `getClientAddress`, ...) are the
 * same references, so state written through either event is shared. The
 * Request is reconstructed (rather than mutating `request.headers` in place)
 * to avoid depending on whether the runtime's `Headers` instance for an
 * incoming request happens to be mutable — `new Request(old, {headers})` is
 * guaranteed to work regardless, and preserves method/body/etc.
 *
 * When the client address can't be resolved: @sveltejs/adapter-bun's
 * `getClientAddress()` throws when `ADDRESS_HEADER` is configured but absent
 * from the request (or `XFF_DEPTH` exceeds the hops present). That's normal
 * for requests that bypass the proxy, most importantly the Dockerfile /
 * docker-compose.yml health checks (`wget http://localhost:3000/api/health`).
 * Only Better Auth's own HTTP routes (`/api/auth/*`, its default basePath,
 * which `svelteKitHandler` dispatches to) consume this header, for rate
 * limiting and the Prelude IP signal. So:
 * - on those routes we keep failing closed (rethrowing, or throwing when the
 *   address comes back empty/undefined), because continuing
 *   without the header would make Better Auth skip rate limiting entirely;
 * - everywhere else we continue with the header absent. A client-supplied
 *   value is still always stripped, so it can never pose as the trusted one.
 */
export function withTrustedIpHeader<E extends RequestEvent>(event: E): E {
	const headerName = config.trustedIpHeader;
	const headers = new Headers(event.request.headers);
	headers.delete(headerName);
	let address: string | undefined;
	try {
		address = event.getClientAddress();
	} catch (err) {
		if (isBetterAuthPath(event.url.pathname)) throw err;
	}
	// adapter-bun's getClientAddress() returns `undefined` (rather than
	// throwing) when ADDRESS_HEADER is unset and the peer has no IP, e.g. a
	// unix socket. And when ADDRESS_HEADER is set it only trims the selected
	// X-Forwarded-For hop without validating it, so `1.2.3.4:5678`, `garbage`
	// or `unknown` come through. Better Auth rejects those as IPs and then
	// skips its per-IP rate limiter. So treat anything that isn't a single IP
	// literal (isIP: 4 or 6, 0 = invalid; IPv4-mapped `::ffff:1.2.3.4` and
	// `::1`/`127.0.0.1` are valid) exactly like a throw: fail closed on Better
	// Auth routes, otherwise continue with the header absent.
	// Mirror Better Auth's `isValidIP` (@better-auth/core utils/ip; not a declared
	// dependency here): zod 4 accepts IPv4 literals and validates IPv6 with
	// `new URL('http://[' + v + ']')`. node:net's isIP is more lenient: it
	// accepts IPv6 zone ids (`fe80::1%en0`), which we reject, and embedded-IPv4
	// shapes (`1:2:3:4::1.2.3.4`) that the URL parser rejects — those are
	// rewritten to hex groups by normalizeClientIp().
	const normalized = address ? normalizeClientIp(address) : null;
	const valid = normalized !== null;
	if (!valid && isBetterAuthPath(event.url.pathname)) {
		throw new Error('Client address could not be determined for a Better Auth request');
	}
	// Forward the normalised form: it is the one Better Auth's validator accepts.
	if (valid) headers.set(headerName, normalized);
	return { ...event, request: new Request(event.request, { headers }) };
}

/**
 * Returns `address` as a form Better Auth accepts, or null if it isn't a
 * single IP literal. A valid IPv6 address ending in a dotted IPv4 tail
 * (`2001:db8:64:ff9b::192.0.2.33`, isIP 6) is rejected by the URL parser
 * Better Auth uses, so the tail is rewritten as two hex groups
 * (`::c000:221`). Zone ids (`%`) stay invalid.
 */
function normalizeClientIp(address: string): string | null {
	const family = isIP(address);
	if (family === 4) return address;
	if (family !== 6 || address.includes('%')) return null;
	let normalized = address;
	const tail = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(address);
	if (tail) {
		const [a, b, c, d] = tail[2].split('.').map(Number);
		normalized = `${tail[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
	}
	return isIP(normalized) === 6 && URL.canParse(`http://[${normalized}]`) ? normalized : null;
}

const BETTER_AUTH_BASE_PATH = '/api/auth';

function isBetterAuthPath(pathname: string): boolean {
	return pathname === BETTER_AUTH_BASE_PATH || pathname.startsWith(`${BETTER_AUTH_BASE_PATH}/`);
}
