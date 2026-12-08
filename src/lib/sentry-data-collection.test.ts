// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, test } from 'vitest';
import * as Sentry from '@sentry/bun';
import { SENTRY_DATA_COLLECTION } from '#lib/sentry-data-collection.js';
import { scrubSentryEvent } from '#lib/sentry-scrub.js';

const headers = {
	cookie: 'qr_amount=fast:3f1c0b52; qr_accept_intent=fast:x',
	'x-forwarded-for': '203.0.113.7',
	'x-real-ip': '203.0.113.7',
	forwarded: 'for=203.0.113.7',
	'cf-connecting-ipv6': '2001:db8::7',
	'x-api-key': 'secret-api-key',
	'x-forwarded-user-agent': 'forwarded-ua',
	'user-agent': 'Mozilla/5.0'
};

function resolve(dataCollection: typeof SENTRY_DATA_COLLECTION | undefined) {
	Sentry.init({
		dsn: 'https://key@o1.ingest.sentry.io/1',
		// Only option resolution is under test; vitest runs under Node, not Bun.
		defaultIntegrations: false,
		tracesSampleRate: 1,
		...(dataCollection ? { dataCollection } : {})
	});
	return Sentry.getClient()!.getDataCollectionOptions();
}

afterEach(async () => {
	await Sentry.close();
});

describe('server Sentry dataCollection policy, resolved by the SDK', () => {
	test('turns off HTTP bodies, user info and cookies', () => {
		const resolved = resolve(SENTRY_DATA_COLLECTION);
		expect(resolved.httpBodies).toEqual([]);
		expect(resolved.userInfo).toBe(false);
		expect(resolved.cookies).toBe(false);
		expect(resolved.urlQueryParams).toBe(false);
		expect(resolved.databaseQueryData).toBe(false);
		expect(resolved.genAI).toEqual({ inputs: false, outputs: false });
	});

	test('is no more permissive than the SDK defaults (no dataCollection)', () => {
		const defaults = resolve(undefined);
		const ours = resolve(SENTRY_DATA_COLLECTION);
		expect(defaults.httpBodies).toEqual([]);
		expect(ours.httpBodies.length).toBeLessThanOrEqual(defaults.httpBodies.length);
		expect(ours.userInfo).toBe(false);
		expect(ours.genAI).toEqual(defaults.genAI);
		expect(ours.databaseQueryData).toBe(defaults.databaseQueryData);
	});

	test('request span attributes (through the scrubber) carry no cookie value or client IP', () => {
		const attrs = Sentry.httpHeadersToSpanAttributes(headers, resolve(SENTRY_DATA_COLLECTION));
		const event = scrubSentryEvent({
			type: 'transaction',
			contexts: { trace: { trace_id: 't', span_id: 's', data: { ...attrs } } },
			spans: [{ span_id: 'c', data: { ...attrs } }]
		});
		const serialized = JSON.stringify(event);
		for (const secret of ['qr_amount', 'qr_accept_intent', '3f1c0b52', '203.0.113.7']) {
			expect(serialized).not.toContain(secret);
		}
		// Even before the scrubber: header collection is off entirely (no
		// substring-matched allowlist that would admit X-Forwarded-User-Agent).
		expect(attrs).toEqual({});
	});

	test('error events (requestDataIntegration path) carry no request headers', () => {
		const event = scrubSentryEvent({
			request: { url: 'https://example.test/home', headers: { ...headers } }
		});
		const serialized = JSON.stringify(event);
		for (const secret of [
			'secret-api-key',
			'2001:db8::7',
			'203.0.113.7',
			'qr_amount',
			'forwarded-ua'
		]) {
			expect(serialized).not.toContain(secret);
		}
		// Only exact-name allowlisted headers survive (not X-Forwarded-User-Agent).
		expect(event.request?.headers).toEqual({ 'user-agent': 'Mozilla/5.0' });
	});
});

describe('regression: a bare { cookies: false } widens collection', () => {
	test('would have exposed forwarded IPs and enabled bodies', () => {
		const widened = resolve({ cookies: false } as typeof SENTRY_DATA_COLLECTION);
		expect(widened.httpBodies.length).toBe(4);
		const attrs = Sentry.httpHeadersToSpanAttributes(headers, widened);
		expect(attrs['http.request.header.x_forwarded_for']).toBe('203.0.113.7');
	});

	test('scrubber still drops client-address header attributes if they ever appear', () => {
		const event = scrubSentryEvent({
			spans: [
				{
					span_id: 'c',
					data: {
						'http.request.header.x_forwarded_for': '203.0.113.7',
						'http.request.header.x_real_ip': '203.0.113.7',
						'http.request.header.forwarded': 'for=203.0.113.7',
						'http.request.header.user_agent': 'UA',
						'http.request.header.x_forwarded_user_agent': 'forwarded-ua',
						'http.request.header.x_api_key': 'secret-api-key'
					}
				}
			]
		});
		expect(JSON.stringify(event)).not.toContain('203.0.113.7');
		// Exact-name allowlist: user_agent survives, look-alikes don't.
		expect(JSON.stringify(event)).toContain('UA');
		expect(JSON.stringify(event)).not.toContain('forwarded-ua');
		expect(JSON.stringify(event)).not.toContain('secret-api-key');
	});
});
