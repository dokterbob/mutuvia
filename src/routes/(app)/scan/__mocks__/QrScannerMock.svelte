<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<!-- Test stand-in for qr-scanner.svelte: "scans" whatever is typed in the box.
     Like the real scanner, it stops reading once onScan returns true. -->
<script lang="ts">
	let { onScan }: { onScan: (data: string) => boolean } = $props();
	let value = $state('');
	let stopped = $state(false);
</script>

<input aria-label="scan payload" bind:value />
<button
	onclick={() => {
		if (!stopped) stopped = onScan(value);
	}}>scan</button
>
<span data-testid="scanner-state">{stopped ? 'stopped' : 'scanning'}</span>
