<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { onDestroy } from 'svelte';
	import { goto } from '$app/navigation';
	import { navigating } from '$app/state';
	import QrScanner from '#lib/components/qr-scanner.svelte';
	import ArrowLeftIcon from '@lucide/svelte/icons/arrow-left';
	import { isRouteMissingError, parsePaymentUrl } from './url-validator';

	let invalidMessage: string | undefined = $state();
	let invalidTimeout: ReturnType<typeof setTimeout> | undefined;
	// Bumped to remount <QrScanner> (which stops its detection loop once
	// onScan returns true) when the navigation it accepted then fails.
	let scannerKey = $state(0);
	// Cleared when this page is torn down, i.e. when a navigation really left it.
	let mounted = true;
	onDestroy(() => {
		mounted = false;
	});
	// A superseded goto() resolves while the newer navigation (e.g. Back to
	// /home) may still be loading; restarting the camera then would re-scan the
	// QR in view and override it. So a restart waits until no navigation is in
	// flight, and is dropped once the page is gone.
	let restartPending = $state(false);
	$effect(() => {
		if (restartPending && !navigating.to && mounted) {
			restartPending = false;
			scannerKey++;
		}
	});

	function showInvalid() {
		invalidMessage = m.scan_invalid_qr();
		clearTimeout(invalidTimeout);
		invalidTimeout = setTimeout(() => {
			invalidMessage = undefined;
		}, 3000);
	}

	function handleScan(data: string): boolean {
		const path = parsePaymentUrl(data);
		if (path) {
			// SvelteKit 3's goto() rejects when the path doesn't resolve to a route
			// within the app — treat that like any other invalid scan. (parsePaymentUrl
			// only returns /accept/* and /send/*, which always have a route, so a
			// route miss is purely defensive today.) A cancelled or superseded
			// navigation is not an invalid scan, and may reject OR resolve (Kit 3.5:
			// only `navigation.complete` rejects; goto() itself resolves). So however
			// goto() settles, if this page is still mounted we never left it, and the
			// scanner — stopped by returning true below — must read codes again.
			goto(path)
				.catch((err) => {
					if (isRouteMissingError(err)) showInvalid();
				})
				.finally(() => {
					if (mounted) restartPending = true;
				});
			return true;
		}

		showInvalid();
		return false;
	}
</script>

<div class="flex min-h-dvh flex-col px-6 pt-14 pb-8">
	<div class="mb-5 flex items-center gap-3">
		<button
			class="flex h-9 w-9 items-center justify-center rounded-full border bg-muted"
			onclick={() => goto('/home')}
			aria-label="Back"
		>
			<ArrowLeftIcon class="h-4 w-4 text-muted-foreground" />
		</button>
		<h1 class="font-serif text-base">{m.scan_title()}</h1>
	</div>

	{#key scannerKey}
		<QrScanner onScan={handleScan} />
	{/key}

	{#if invalidMessage}
		<div class="mt-4 rounded-xl bg-destructive/10 px-4 py-3 text-center text-sm text-destructive">
			{invalidMessage}
		</div>
	{/if}
</div>
