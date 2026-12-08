// SPDX-License-Identifier: AGPL-3.0-or-later

import { defineEnvVars } from '@sveltejs/kit/env';

// SvelteKit 3 only exposes the variables declared here through
// `$app/env/private` and `$app/env/public` (the old `$env/dynamic/*` modules
// are aliases onto them and are empty without this file).
//
// Every schema is deliberately permissive: it returns the raw
// `string | undefined` unchanged, so declaring a variable never makes the build
// or server start fail. Defaults and validation live in `#lib/config.ts`
// (lazy getters + `validateConfig()`), which stays the single source of truth.
//
// Nothing is `static`: values are read from the environment when the server
// starts (as `$env/dynamic/*` did), never inlined at build time. That matters
// most for NODE_ENV — see `config.isProduction`.
const optionalString = (value: string | undefined) => value;

const privateVar = { schema: optionalString } as const;
const publicVar = { schema: optionalString, public: true } as const;

export const variables = defineEnvVars({
	// ── Public (also shipped to the browser) ──
	PUBLIC_APP_NAME: publicVar,
	PUBLIC_APP_TAGLINE: publicVar,
	PUBLIC_COMMUNITY_DOC_URL: publicVar,
	PUBLIC_SENTRY_DSN: publicVar,
	PUBLIC_SENTRY_TRACES_SAMPLE_RATE: publicVar,
	PUBLIC_UNIT_DISPLAY_NAME: publicVar,
	PUBLIC_UNIT_SYMBOL: publicVar,
	PUBLIC_VAPID_KEY: publicVar,

	// ── Private ──
	ADDRESS_HEADER: privateVar,
	ANDROID_PACKAGE_NAME: privateVar,
	ANDROID_SHA256_FINGERPRINTS: privateVar,
	APP_URL: privateVar,
	BETTER_AUTH_SECRET: privateVar,
	DATABASE_URL: privateVar,
	DB_FILE_NAME: privateVar,
	DB_PROVIDER: privateVar,
	DEV_LOG_OTP: privateVar,
	EXPIRED_QR_RETENTION_SECONDS: privateVar,
	HSTS_INCLUDE_SUBDOMAINS: privateVar,
	HSTS_MAX_AGE_SECONDS: privateVar,
	IDLE_TIMEOUT: privateVar,
	MAX_TRANSACTION_AMOUNT: privateVar,
	NODE_ENV: privateVar,
	ORIGIN: privateVar,
	OTP_THROTTLE_DISABLE_FOR_TESTING: privateVar,
	PHONE_COUNTRY_ALLOWLIST: privateVar,
	PRELUDE_API_TOKEN: privateVar,
	PRIVATE_VAPID_KEY: privateVar,
	PROTOCOL_HEADER: privateVar,
	PUSH_ENDPOINT_EXTRA_HOSTS: privateVar,
	QR_MAX_TTL_SECONDS: privateVar,
	QR_TTL_SECONDS: privateVar,
	RATE_LIMIT_DISABLE_FOR_TESTING: privateVar,
	RENDER_EXTERNAL_URL: privateVar,
	REUSABLE_QR_TTL_SECONDS: privateVar,
	SENTRY_TUNNEL_MAX_BODY_BYTES: privateVar,
	SENTRY_TUNNEL_UPSTREAM_TIMEOUT_MS: privateVar,
	SMTP_FROM: privateVar,
	SMTP_HOST: privateVar,
	SMTP_PASS: privateVar,
	SMTP_PORT: privateVar,
	SMTP_SECURE: privateVar,
	SMTP_USER: privateVar,
	TRUSTED_IP_HEADER: privateVar,
	UNIT_CODE: privateVar,
	VAPID_SUBJECT: privateVar
});
