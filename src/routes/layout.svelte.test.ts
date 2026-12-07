// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `navigating` from `$app/state` is always an object (its `from`/`to`/... are
// null while idle) — unlike `$navigating` from `$app/stores`, which could be
// null. `{#if navigating}` was therefore always truthy, so the top-of-page
// loading bar must key off `navigating.to`.

import { describe, test, expect, vi } from 'vitest';
import { render } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';

const { navigatingState } = vi.hoisted(() => ({
	navigatingState: { to: null as { url: URL } | null }
}));

vi.mock('$app/state', () => ({
	page: { url: new URL('http://localhost/home') },
	navigating: {
		get to() {
			return navigatingState.to;
		}
	}
}));
vi.mock('$app/env', () => ({ dev: true }));
vi.mock('#lib/components/ui/sonner/index.js', async () => {
	const { default: ToasterMock } = await import('./__mocks__/ToasterMock.svelte');
	return { Toaster: ToasterMock };
});

import Layout from './+layout.svelte';

const children = createRawSnippet(() => ({ render: () => '<p>content</p>' }));

function renderLayout() {
	return render(Layout, { props: { data: { appName: 'Mutuvia', appUser: null }, children } });
}

describe('root layout loading bar', () => {
	describe('Given no navigation is in progress (navigating.to is null)', () => {
		test('→ does not render the loading bar', () => {
			navigatingState.to = null;
			const { container } = renderLayout();

			expect(container.querySelector('.animate-pulse')).toBeNull();
		});
	});

	describe('Given a navigation is in progress', () => {
		test('→ renders the loading bar', () => {
			navigatingState.to = { url: new URL('http://localhost/send') };
			const { container } = renderLayout();

			expect(container.querySelector('.animate-pulse')).not.toBeNull();
		});
	});
});
