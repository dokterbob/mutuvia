import adapter from '@sveltejs/adapter-bun';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vitest/config';
import { sentrySvelteKit } from '@sentry/sveltekit';
import { paraglideVitePlugin } from '@inlang/paraglide-js';
import { withPwa } from '@vite-pwa/sveltekit';
import { readFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { ViteDevServer } from 'vite';

const pkg = JSON.parse(readFileSync('package.json', 'utf-8')) as { version: string };

function hashFile(path: string): string {
	return createHash('sha256').update(readFileSync(path)).digest('hex');
}

// Self-host the QR scanner's WASM module rather than letting barcode-detector's
// ponyfill fetch it from fastly.jsdelivr.net at runtime (see
// src/lib/components/qr-scanner.svelte's setZXingModuleOverrides call and
// the `csp` option's connect-src comment below — the CSP must stay same-origin).
// Copied from node_modules at config-load time (both `bun run dev` and
// `bun run build` load this file before anything else runs) rather than
// committed to the repo, so an upgrade of the `barcode-detector`/`zxing-wasm`
// dependency can never leave a stale binary behind — see
// src/lib/wasm-integrity.test.ts, which asserts the served copy's sha256
// still matches node_modules AND matches barcode-detector's own exported
// ZXING_WASM_SHA256 constant.
const ZXING_WASM_SOURCE = 'node_modules/zxing-wasm/dist/reader/zxing_reader.wasm';
const ZXING_WASM_STATIC_PATH = 'static/wasm/zxing_reader.wasm';
mkdirSync('static/wasm', { recursive: true });
copyFileSync(ZXING_WASM_SOURCE, ZXING_WASM_STATIC_PATH);
const zxingWasmHash = hashFile(ZXING_WASM_STATIC_PATH);

// In dev, populate APP_URL from Vite's resolved URLs so that mobile testing
// (--host) works without manual config. Prefer the network (LAN) URL.
const devUrlPlugin = {
	name: 'dev-url',
	configureServer(server: ViteDevServer) {
		server.httpServer?.once('listening', () => {
			if (!process.env.APP_URL) {
				const url = server.resolvedUrls?.network[0] ?? server.resolvedUrls?.local[0];
				if (url) {
					process.env.APP_URL = url.replace(/\/$/, '');
					console.log(`\n  APP_URL → ${process.env.APP_URL}\n`);
				}
			}
		});
	}
};

export default defineConfig({
	define: {
		__APP_VERSION__: JSON.stringify(pkg.version)
	},
	plugins: [
		devUrlPlugin,
		paraglideVitePlugin({
			project: './project.inlang',
			outdir: './src/lib/paraglide',
			strategy: ['cookie', 'preferredLanguage', 'baseLocale']
		}),
		tailwindcss(),
		sentrySvelteKit({
			// Source map upload requires SENTRY_AUTH_TOKEN, SENTRY_ORG, SENTRY_PROJECT env vars.
			// Disabled automatically when SENTRY_AUTH_TOKEN is not set.
			autoUploadSourceMaps: !!process.env.SENTRY_AUTH_TOKEN
		}),

		// withPwa() wraps sveltekit() (and the adapter) and returns the SvelteKit
		// plugin(s) plus the PWA plugins, so plugin order is unchanged: sveltekit()
		// first, PWA second. First argument = SvelteKit config (formerly
		// svelte.config.js); second = PWA options.
		withPwa(
			{
				// precompress: the previous adapter (svelte-adapter-bun) defaulted to
				// true (.br/.gz variants negotiated per request); adapter-bun
				// defaults to false. Keep parity so the Docker image still serves
				// compressed client assets without a compressing proxy.
				adapter: adapter({ precompress: true }),
				compilerOptions: {
					// Force runes mode for app code only (never for node_modules).
					runes: ({ filename }) => (filename.includes('node_modules') ? undefined : true)
				},
				// @vite-pwa/sveltekit registers the service worker via virtual:pwa-register (hooks.client.ts).
				// Disable SvelteKit's built-in registration to prevent a duplicate inline script that uses
				// a relative path and causes 404s on sub-routes like /onboarding/service-worker.js.
				// The service worker source deliberately lives in src/pwa/ (not src/service-worker.*):
				// Kit 3 builds src/service-worker.* itself, which would clash with the PWA plugin's build.
				// See: https://unplugin-pwa.netlify.app/frameworks/sveltekit
				serviceWorker: { register: false },
				// `auto` mode: nonces for dynamically-rendered pages, hashes for
				// prerendered ones (see the Csp constructor in @sveltejs/kit's
				// runtime/server/page/csp.js — `use_hashes = mode === 'hash' ||
				// (mode === 'auto' && prerender)`, passed down to its CspProvider). Nothing in this app is
				// prerendered (no `export const prerender` anywhere), so every
				// response gets a fresh per-request nonce, and the policy is always
				// sent as a header, never a <meta> tag (SvelteKit's `CspProvider#get_header`
				// drops `frame-ancestors`/`report-uri`/`sandbox` from the <meta>
				// variant specifically because browsers ignore them there — but
				// since `mode: 'auto'` never uses the <meta> delivery path for a
				// non-prerendered page at all, that's moot here: confirmed via
				// `curl -i` against the built server, see the PR report).
				csp: {
					mode: 'auto',
					directives: {
						'default-src': ['self'],
						// 'wasm-unsafe-eval' is required for the QR scanner's
						// self-hosted zxing-wasm module: CSP3 gates
						// WebAssembly.instantiate/compile under script-src
						// separately from same-origin fetch permissions (which
						// connect-src already covers) — self-hosting the .wasm file
						// does NOT remove the need for this keyword. Verified
						// against the real scanner via a Playwright
						// securitypolicyviolation listener; without it, WASM
						// instantiation is blocked and scanning never starts.
						'script-src': ['self', 'wasm-unsafe-eval'],
						// Svelte never renders inline event-handler attributes
						// (onclick="..." etc — compiled components use
						// addEventListener, not markup attributes), so this directive
						// has nothing legitimate to allow. Unlike style-src-attr,
						// SvelteKit's Csp class doesn't manage script-src-attr at all
						// (see runtime/server/page/csp.js — it only ever reads/writes
						// script-src, script-src-elem, style-src, style-src-attr and
						// style-src-elem), so setting it is purely our own choice, not
						// something SvelteKit needs an escape hatch for. Verified the
						// full E2E suite (including every bits-ui portal/dialog)
						// stays green with this set. (The Sentry feedback widget is
						// not registered at all — see src/hooks.client.ts's comment —
						// so it's moot for this directive specifically.)
						'script-src-attr': ['none'],
						// Plain `style-src` deliberately omits 'unsafe-inline' so
						// SvelteKit nonces Svelte's compiled component <style> tags
						// automatically (CspProvider#add_style). Inline `style="..."`
						// ATTRIBUTES are the separate `style-src-attr` directive,
						// which nonces/hashes don't cover for attributes set via the
						// DOM `style` property (bits-ui's floating-ui positioning,
						// Svelte's transition/animate directives, and the literal
						// `style="display: contents"` in app.html) — allowing
						// 'unsafe-inline' there only (not on style-src itself) keeps
						// the no-arbitrary-<style>-block guarantee while unblocking
						// those. Verified via Playwright across bits-ui portals
						// (dropdowns, dialogs, popovers) and page transitions.
						'style-src': ['self'],
						'style-src-attr': ['unsafe-inline'],
						'img-src': ['self', 'data:', 'blob:'],
						// Sentry goes through the same-origin /sentry-tunnel, never
						// directly to an ingest host. Web Push subscription delivery
						// is the browser's own PushManager -> push service, not a
						// `fetch()` from page/SW code, so it isn't governed by
						// connect-src at all.
						'connect-src': ['self'],
						// Only the PWA service worker. Sentry Session Replay (whose
						// compression worker would need 'blob:') is deliberately not
						// enabled — see src/hooks.client.ts.
						'worker-src': ['self'],
						'frame-ancestors': ['none'],
						'base-uri': ['self'],
						'form-action': ['self'],
						'object-src': ['none']
					}
				}
			},
			{
				registerType: 'autoUpdate',
				// 'buildSW' (formerly 'injectManifest'): the PWA plugin bundles our TypeScript
				// service worker and injects the precache manifest. Output is
				// service-worker.js (derived from swSrc), served at /service-worker.js.
				strategies: 'buildSW',
				// Force an absolute SW registration path so browsers on sub-routes like
				// /onboarding don't resolve './service-worker.js' relative to the page URL.
				// Without this, Workbox/registerSW can use './service-worker.js', which
				// then 404s when loaded from sub-route pages.
				scope: '/',
				buildBase: '/',
				manifest: {
					name: process.env.PUBLIC_APP_NAME || 'Mutuvia',
					short_name: process.env.PUBLIC_APP_NAME || 'Mutuvia',
					description: 'Mutual credit for your community',
					theme_color: '#2D4A32',
					background_color: '#ffffff',
					display: 'standalone',
					start_url: '/',
					id: '/',
					scope: '/',
					screenshots: [
						{
							src: '/screenshots/desktop.png',
							sizes: '1280x720',
							type: 'image/png',
							form_factor: 'wide',
							label: 'Mutuvia home screen on desktop'
						},
						{
							src: '/screenshots/mobile.png',
							sizes: '750x1334',
							type: 'image/png',
							form_factor: 'narrow',
							label: 'Mutuvia home screen on mobile'
						}
					],
					share_target: {
						action: '/share',
						method: 'POST',
						enctype: 'multipart/form-data',
						params: {
							title: 'title',
							text: 'text',
							url: 'url'
						}
					}
				},
				pwaAssets: {
					preset: 'minimal-2023',
					image: 'static/favicon.svg',
					overrideManifestIcons: true
				},
				additionalManifestEntries: [
					{ url: '/offline.html', revision: hashFile('static/offline.html') },
					// ~1MB — precached so the scanner works offline too; revision is
					// the file's own sha256, so a dependency bump that changes the
					// binary automatically busts the SW cache entry.
					{ url: '/wasm/zxing_reader.wasm', revision: zxingWasmHash }
				],
				buildSW: {
					swSrc: 'src/pwa/service-worker.ts',
					globPatterns: ['client/**/*.{js,css,ico,png,svg,webp,woff,woff2}'],
					// @vite-pwa/sveltekit globs relative to .svelte-kit/output, so every
					// matched path starts with "client/". The bun adapter serves those
					// files at "/" (without the prefix), so we must strip it here.
					modifyURLPrefix: { 'client/': '' },
					// pwaAssets injects icons into manifest.webmanifest, producing entries
					// that duplicate those from the glob after the prefix is stripped.
					// Workbox throws add-to-cache-list-conflicting-entries on duplicates.
					// Deduplicate by URL, keeping the last (pwaAssets-modified) entry.
					manifestTransforms: [
						(manifest) => {
							const byUrl = new Map(manifest.map((e) => [e.url, e]));
							return { manifest: [...byUrl.values()], warnings: [] };
						}
					]
				}
			}
		)
	],
	ssr: {
		external: ['bun:sqlite', 'bun:sql', '@sentry/sveltekit', '@sentry/bun']
	},
	test: {
		expect: { requireAssertions: true },
		coverage: {
			provider: 'istanbul',
			reporter: ['text', 'json-summary'],
			reportOnFailure: true,
			include: ['src/**/*.{ts,js,svelte}'],
			exclude: [
				'src/**/*.{test,spec}.{ts,js}',
				'src/**/*.svelte.{test,spec}.{ts,js}',
				'src/lib/paraglide/**',
				'src/lib/test-setup.ts',
				'src/pwa/service-worker.ts',
				'src/app.d.ts'
			]
		},
		projects: [
			{
				extends: './vite.config.ts',
				resolve: {
					conditions: ['browser']
				},
				test: {
					name: 'client',
					environment: 'jsdom',
					include: ['src/**/*.svelte.{test,spec}.{js,ts}'],
					exclude: ['src/lib/server/**'],
					setupFiles: ['src/lib/test-setup.ts']
				}
			},

			{
				extends: './vite.config.ts',
				test: {
					name: 'server',
					environment: 'node',
					// scripts/**: standalone CLI scripts (e.g. generate-secret.ts)
					// with no Svelte/browser surface — same "server" project as
					// src/lib/server/**.
					include: ['src/**/*.{test,spec}.{js,ts}', 'scripts/**/*.{test,spec}.{js,ts}'],
					exclude: ['src/**/*.svelte.{test,spec}.{js,ts}'],
					server: {
						deps: {
							external: ['bun:sqlite']
						}
					}
				}
			}
		]
	}
});
