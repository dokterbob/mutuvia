// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Server-side Sentry `dataCollection` policy (see src/instrumentation.server.ts).
//
// Why every field is spelled out: in @sentry/core, passing ANY `dataCollection`
// object switches the base for omitted fields from the privacy-preserving
// `sendDefaultPii: false` defaults to permissive ones (resolveDataCollectionOptions.js:
// `options.dataCollection != null ? DEFAULTS : defaultPiiToCollectionOptions(...)`).
// A bare `{ cookies: false }` therefore enabled raw X-Forwarded-For / X-Real-IP
// span attributes, user info and all four HTTP body categories. Each key of the
// SDK's `DataCollection` type is set here, at least as restrictive as the
// defaults without `dataCollection` and with cookies off.
//
// The span-attribute path (bunServerIntegration, @sentry/sveltekit's sentryHandle)
// turns request headers into `http.request.header.*` attributes, including one
// `http.request.header.cookie.<name>` per cookie (qr_amount / qr_accept_intent
// carry a payment-request id). `cookies: false` drops those, and
// `httpHeaders: false` turns header attributes off entirely: the SDK matches
// `allow`/`deny` entries by substring (an `allow: ['user-agent']` also admits
// `X-Forwarded-User-Agent`), so an allowlist is not a safe boundary. It also
// makes requestDataIntegration default to `include.headers: false`, which
// keeps raw request headers (custom auth/IP headers) out of error events.

import type * as Sentry from '@sentry/bun';

type DataCollection = NonNullable<NonNullable<Parameters<typeof Sentry.init>[0]>['dataCollection']>;

export const SENTRY_DATA_COLLECTION = {
	userInfo: false,
	cookies: false,
	httpHeaders: false,
	httpBodies: [],
	// Query values can carry phone/email (`?dest=`); the scrubber also covers URLs.
	urlQueryParams: false,
	graphQL: { document: false, variables: false },
	genAI: { inputs: false, outputs: false },
	databaseQueryData: false,
	// Same as the SDK default without `dataCollection`.
	stackFrameVariables: true,
	frameContextLines: 7
} satisfies DataCollection;
