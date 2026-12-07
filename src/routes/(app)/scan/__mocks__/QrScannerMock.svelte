<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<!-- Test stand-in for qr-scanner.svelte: "scans" whatever is typed in the box. -->
<script lang="ts">
	let { onScan }: { onScan: (data: string) => boolean } = $props();
	let value = $state('');
</script>

<input aria-label="scan payload" bind:value />
<button onclick={() => onScan(value)}>scan</button>
