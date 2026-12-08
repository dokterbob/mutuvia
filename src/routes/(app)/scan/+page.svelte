<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { goto } from '$app/navigation';
	import QrScanner from '#lib/components/qr-scanner.svelte';
	import ArrowLeftIcon from '@lucide/svelte/icons/arrow-left';
	import { isRouteMissingError, parsePaymentUrl } from './url-validator';

	let invalidMessage: string | undefined = $state();
	let invalidTimeout: ReturnType<typeof setTimeout> | undefined;
	// Bumped to remount <QrScanner> (which stops its detection loop once
	// onScan returns true) when the navigation it accepted then fails.
	let scannerKey = $state(0);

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
			// within the app — treat that like any other invalid scan. It also
			// rejects when a navigation is cancelled or superseded; those are not
			// invalid scans, so they are ignored. (parsePaymentUrl only returns
			// /accept/* and /send/*, which always have a route, so a route miss is
			// purely defensive today.)
			goto(path).catch((err) => {
				if (isRouteMissingError(err)) showInvalid();
				// We stayed on this page, so the scanner must read codes again.
				scannerKey++;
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
