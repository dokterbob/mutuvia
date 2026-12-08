// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, fireEvent, screen, waitFor } from '@testing-library/svelte';
import ScanPage from './+page.svelte';
import { navigating } from './__mocks__/state.svelte';
import { isRouteMissingError, parsePaymentUrl } from './url-validator';

const { gotoMock } = vi.hoisted(() => ({ gotoMock: vi.fn() }));

vi.mock('$app/navigation', () => ({ goto: gotoMock }));
vi.mock('$app/state', async () => await import('./__mocks__/state.svelte'));
vi.mock('#lib/paraglide/messages.js', () => ({
	scan_title: () => 'Scan',
	scan_invalid_qr: () => 'Invalid QR code'
}));
vi.mock('#lib/components/qr-scanner.svelte', async () => {
	const { default: QrScannerMock } = await import('./__mocks__/QrScannerMock.svelte');
	return { default: QrScannerMock };
});

async function scan(payload: string) {
	await fireEvent.input(screen.getByLabelText('scan payload'), { target: { value: payload } });
	await fireEvent.click(screen.getByText('scan'));
}

describe('scan page', () => {
	beforeEach(() => {
		gotoMock.mockReset();
		navigating.to = null;
	});

	describe('Given a recognised payment URL', () => {
		test('→ navigates to its pathname and shows no error', async () => {
			gotoMock.mockResolvedValue(undefined);
			render(ScanPage);

			await scan('https://app.example.com/accept/abc123');

			expect(gotoMock).toHaveBeenCalledWith('/accept/abc123');
			expect(screen.queryByText('Invalid QR code')).toBeNull();
		});
	});

	describe('Given a URL that goto() rejects because it matches no route (SvelteKit 3)', () => {
		test('→ shows the same invalid-QR message instead of an unhandled rejection', async () => {
			gotoMock.mockRejectedValue(new Error('https://svelte.dev/e/kit/navigation_route_missing'));
			render(ScanPage);

			await scan('https://app.example.com/accept/abc123');

			await waitFor(() => expect(screen.getByText('Invalid QR code')).toBeTruthy());
		});
	});

	describe('Given a navigation that goto() rejects after the scanner accepted the code', () => {
		test('→ the scanner is restarted instead of staying stopped', async () => {
			gotoMock.mockRejectedValue(new Error('https://svelte.dev/e/kit/navigation_route_missing'));
			render(ScanPage);

			await scan('https://app.example.com/accept/abc123');

			await waitFor(() => expect(screen.getByTestId('scanner-state').textContent).toBe('scanning'));
		});
	});

	describe('Given a cancelled or superseded navigation, where goto() resolves but the page stays mounted', () => {
		test('→ the scanner is restarted, shows no invalid-QR message, and accepts a second scan', async () => {
			gotoMock.mockResolvedValue(undefined);
			render(ScanPage);

			await scan('https://app.example.com/accept/abc123');

			await waitFor(() => expect(screen.getByTestId('scanner-state').textContent).toBe('scanning'));
			expect(screen.queryByText('Invalid QR code')).toBeNull();

			await scan('https://app.example.com/send/def456');

			expect(gotoMock).toHaveBeenCalledTimes(2);
			expect(gotoMock).toHaveBeenLastCalledWith('/send/def456');
		});
	});

	describe('Given goto() resolves while a later navigation (e.g. Back) is still pending', () => {
		test('→ the scanner restarts only once that navigation settles', async () => {
			gotoMock.mockImplementation(async () => {
				navigating.to = { url: new URL('http://localhost/home') };
			});
			render(ScanPage);

			await scan('https://app.example.com/accept/abc123');
			await new Promise((r) => setTimeout(r, 0));
			expect(screen.getByTestId('scanner-state').textContent).toBe('stopped');

			navigating.to = null;
			await waitFor(() => expect(screen.getByTestId('scanner-state').textContent).toBe('scanning'));
		});

		test('→ never restarts if the page is unmounted before it settles', async () => {
			gotoMock.mockImplementation(async () => {
				navigating.to = { url: new URL('http://localhost/home') };
			});
			const { unmount } = render(ScanPage);

			await scan('https://app.example.com/accept/abc123');
			await new Promise((r) => setTimeout(r, 0));
			unmount();
			navigating.to = null;
			await new Promise((r) => setTimeout(r, 0));

			expect(screen.queryByTestId('scanner-state')).toBeNull();
		});
	});

	describe('Given a navigation that goto() rejects with a non-route error (e.g. aborted)', () => {
		test.each(['navigation cancelled', 'navigation aborted'])(
			'→ (%s) does not show the invalid-QR message',
			async (message) => {
				gotoMock.mockRejectedValue(new Error(message));
				render(ScanPage);

				await scan('https://app.example.com/accept/abc123');
				await new Promise((r) => setTimeout(r, 0));

				expect(screen.queryByText('Invalid QR code')).toBeNull();
			}
		);
	});

	describe('Given a navigation that succeeds and unmounts the page', () => {
		test('→ the scanner is not restarted', async () => {
			let finish!: () => void;
			gotoMock.mockReturnValue(new Promise<void>((r) => (finish = r)));
			const { unmount } = render(ScanPage);

			await scan('https://app.example.com/accept/abc123');
			unmount();
			finish();
			await new Promise((r) => setTimeout(r, 0));

			expect(gotoMock).toHaveBeenCalledTimes(1);
		});
	});

	describe('Given text that is not a payment URL', () => {
		test('→ shows the invalid-QR message and never navigates', async () => {
			render(ScanPage);

			await scan('https://evil.example.com/steal/data');

			expect(screen.getByText('Invalid QR code')).toBeTruthy();
			expect(gotoMock).not.toHaveBeenCalled();
		});
	});
});

describe('parsePaymentUrl', () => {
	describe('Given a single-use /accept/[token] QR URL', () => {
		test('→ returns /accept pathname', () => {
			expect(parsePaymentUrl('https://app.example.com/accept/some-jwt-token')).toBe(
				'/accept/some-jwt-token'
			);
		});

		test('→ pathname extracted correctly', () => {
			expect(parsePaymentUrl('https://app.example.com/accept/abc123')).toBe('/accept/abc123');
		});
	});

	describe('Given a reusable /send/[id] QR URL', () => {
		test('→ returns /send pathname', () => {
			expect(parsePaymentUrl('https://app.example.com/send/pr-reusable-uuid')).toBe(
				'/send/pr-reusable-uuid'
			);
		});
	});

	describe('Given an invalid URL', () => {
		test('→ returns null for plain string', () => {
			expect(parsePaymentUrl('not-a-url')).toBeNull();
		});

		test('→ returns null for unrelated path', () => {
			expect(parsePaymentUrl('https://evil.example.com/steal/data')).toBeNull();
		});

		test('→ returns null for /home URL', () => {
			expect(parsePaymentUrl('https://app.example.com/home')).toBeNull();
		});

		test('→ returns null for /accept/ with trailing slash only', () => {
			expect(parsePaymentUrl('https://app.example.com/accept/')).toBeNull();
		});

		test('→ returns null for /send/ with trailing slash only', () => {
			expect(parsePaymentUrl('https://app.example.com/send/')).toBeNull();
		});

		test('→ returns null for /send/ with nested path segments', () => {
			expect(parsePaymentUrl('https://app.example.com/send/foo/bar')).toBeNull();
		});

		test('→ returns null for /accept/ with nested path segments', () => {
			expect(parsePaymentUrl('https://app.example.com/accept/foo/bar')).toBeNull();
		});
	});
});

describe('isRouteMissingError', () => {
	test('→ recognises the production and dev route-miss errors', () => {
		expect(
			isRouteMissingError(new Error('https://svelte.dev/e/kit/navigation_route_missing'))
		).toBe(true);
		expect(
			isRouteMissingError(new Error('navigation_route_missing\nCannot use `goto` with a URL'))
		).toBe(true);
	});

	test('→ rejects cancellations and non-errors', () => {
		expect(isRouteMissingError(new Error('navigation cancelled'))).toBe(false);
		expect(isRouteMissingError('navigation_route_missing')).toBe(false);
	});
});
