<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { goto, invalidateAll } from '$app/navigation';
	import { sseManager } from '#lib/sse-client.js';
	import { Card } from '#lib/components/ui/card/index.js';
	import ArrowUpIcon from '@lucide/svelte/icons/arrow-up';
	import ArrowDownIcon from '@lucide/svelte/icons/arrow-down';
	import ScanLineIcon from '@lucide/svelte/icons/scan-line';
	import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
	import { NavMenu } from '#lib/components/ui/nav-menu/index.js';

	import { browser } from '$app/environment';
	import { getLocale } from '#lib/paraglide/runtime.js';
	import { formatTimeRemaining, remainingSeconds } from '#lib/format-time.js';
	import { now } from '#lib/now.svelte.js';
	import { toast } from 'svelte-sonner';

	let { data } = $props();

	// Confirm a just-accepted QR (flash set by the accept action's redirect
	// here). The Toaster's live region announces it to screen readers.
	$effect(() => {
		const flash = data.acceptFlash;
		if (!flash) return;
		toast.success(
			flash.direction === 'send'
				? m.toast_accept_received({ amount: flash.amount, name: flash.name })
				: m.toast_accept_paid({ amount: flash.amount, name: flash.name })
		);
	});

	// Live expiry: rows count down off the shared clock and flip to "Expired"
	// the moment the countdown reaches 0, without waiting for a reload to get
	// the server's `isExpired`.
	function secondsLeft(expiresAt: Date | string): number {
		return remainingSeconds(expiresAt, now.current);
	}
	function isItemExpired(item: { isExpired: boolean; expiresAt: Date | string | null }): boolean {
		return item.isExpired || (item.expiresAt != null && secondsLeft(item.expiresAt) <= 0);
	}

	let hasCamera = $state(false);

	// Refresh page data when a settlement occurs so balance and transactions stay current.
	$effect(() => {
		return sseManager.on({
			onQrCompleted: () => {
				invalidateAll();
			},
			onQrDeclined: () => {
				invalidateAll();
			},
			onReusablePayment: () => {
				invalidateAll();
			}
		});
	});

	$effect(() => {
		if (!browser) return;
		navigator.mediaDevices?.enumerateDevices().then((devices) => {
			hasCamera = devices.some((d) => d.kind === 'videoinput');
		});
	});

	type TimeOfDay = 'morning' | 'afternoon' | 'evening' | 'night';

	function getTimeOfDay(): TimeOfDay {
		const hour = new Date().getHours();
		if (hour >= 5 && hour < 12) return 'morning';
		if (hour >= 12 && hour < 17) return 'afternoon';
		if (hour >= 17 && hour < 21) return 'evening';
		return 'night';
	}

	const timeOfDay: TimeOfDay = $derived(getTimeOfDay());

	const greetingFns = {
		morning: m.home_greeting_morning,
		afternoon: m.home_greeting_afternoon,
		evening: m.home_greeting_evening,
		night: m.home_greeting_night
	} as const;

	function timeAgo(date: Date | string): string {
		const now = Date.now();
		const then = new Date(date).getTime();
		const diff = Math.floor((now - then) / 1000);
		if (diff < 60) return m.time_just_now();
		if (diff < 3600) return m.time_minutes_ago({ count: String(Math.floor(diff / 60)) });
		if (diff < 86400) return m.time_hours_ago({ count: String(Math.floor(diff / 3600)) });
		return m.time_days_ago({ count: String(Math.floor(diff / 86400)) });
	}
</script>

<div class="flex min-h-dvh flex-col px-6 pt-14 pb-8">
	<!-- Header -->
	<div class="mb-1.5 flex items-center justify-between">
		<span class="font-serif text-base text-foreground">
			{data.appUser?.displayName ? `Mutuvia` : 'Mutuvia'}
		</span>
		<NavMenu />
	</div>
	<p class="mb-5 text-sm text-muted-foreground">
		{greetingFns[timeOfDay]({ name: data.appUser?.displayName ?? '' })}
	</p>

	<!-- Balance card -->
	<Card class="relative mb-4 overflow-hidden rounded-3xl bg-[#2D4A32] p-7 text-white shadow-lg">
		<div class="absolute -top-10 -right-10 h-44 w-44 rounded-full bg-white/[0.04]"></div>
		<p class="mb-2 text-[11.5px] font-medium tracking-[0.15em] text-white/65 uppercase">
			{m.home_balance_label()}
		</p>
		<p class="mb-2.5 font-serif text-5xl font-semibold tracking-tight">
			{data.formattedBalance}
		</p>
		<p class="text-sm font-light text-white/70">
			{#if data.balance > 0}
				{m.home_balance_positive()}
			{:else if data.balance < 0}
				{m.home_balance_negative()}
			{:else if data.recentTransactions.length === 0}
				{m.home_balance_first_use()}
			{:else}
				{m.home_balance_zero()}
			{/if}
		</p>
	</Card>

	<!-- Action buttons -->
	<div class="mb-5 grid {hasCamera ? 'grid-cols-3' : 'grid-cols-2'} gap-3">
		<button
			class="flex flex-col items-center gap-2 rounded-2xl border bg-muted p-4"
			onclick={() => goto('/send')}
		>
			<div class="flex h-11 w-11 items-center justify-center rounded-xl bg-[#2D4A32] text-white">
				<ArrowUpIcon class="h-5 w-5" />
			</div>
			<span class="text-sm font-medium">{m.home_send()}</span>
		</button>
		{#if hasCamera}
			<button
				class="flex flex-col items-center gap-2 rounded-2xl border bg-muted p-4"
				onclick={() => goto('/scan')}
			>
				<div class="flex h-11 w-11 items-center justify-center rounded-xl bg-[#2D4A32] text-white">
					<ScanLineIcon class="h-5 w-5" />
				</div>
				<span class="text-sm font-medium">{m.home_scan()}</span>
			</button>
		{/if}
		<button
			class="flex flex-col items-center gap-2 rounded-2xl border bg-muted p-4"
			onclick={() => goto('/receive')}
		>
			<div class="flex h-11 w-11 items-center justify-center rounded-xl bg-[#2D4A32] text-white">
				<ArrowDownIcon class="h-5 w-5" />
			</div>
			<span class="text-sm font-medium">{m.home_receive()}</span>
		</button>
	</div>

	<!-- Pending QRs -->
	{#if data.pendingItems.length > 0}
		<div class="mb-2.5 flex items-center justify-between">
			<span class="font-serif text-base">{m.home_pending()}</span>
		</div>
		<div class="mb-4 space-y-0">
			{#each data.pendingItems as item (item.id)}
				{#if item.reusable}
					{#if isItemExpired(item)}
						<!-- A reusable QR can now have a real expiry (see PR #137) and
						     expire while still `status: 'active'` in the DB — show it
						     the same way as an expired one-time QR instead of a live link. -->
						<div class="flex items-center justify-between border-b py-3 opacity-60 last:border-b-0">
							<div>
								<p class="text-sm font-medium">
									{item.direction === 'send'
										? m.home_pending_send({ amount: item.formattedAmount ?? m.home_open_amount() })
										: m.home_pending_receive({
												amount: item.formattedAmount ?? m.home_open_amount()
											})}
								</p>
								{#if item.note}
									<p class="text-xs text-muted-foreground">{item.note}</p>
								{/if}
							</div>
							<p class="text-xs text-red-600">{m.home_pending_expired()}</p>
						</div>
					{:else if item.isPaused}
						<div class="flex items-center justify-between border-b py-3 last:border-b-0">
							<div>
								<p class="text-sm font-medium">
									{item.direction === 'send'
										? m.home_pending_send({ amount: item.formattedAmount ?? m.home_open_amount() })
										: m.home_pending_receive({
												amount: item.formattedAmount ?? m.home_open_amount()
											})}
								</p>
								{#if item.note}
									<p class="text-xs text-muted-foreground">{item.note}</p>
								{/if}
								<p class="text-xs text-muted-foreground">
									{item.paymentCount === 1
										? m.home_reusable_payment_count_singular({ count: String(item.paymentCount) })
										: m.home_reusable_payment_count_plural({ count: String(item.paymentCount) })}
								</p>
							</div>
							<div class="flex items-center gap-2">
								<span
									class="inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800"
								>
									{m.home_paused_badge()}
								</span>
								<form method="POST" action="/receive?/resume">
									<input type="hidden" name="qrId" value={item.id} />
									<button type="submit" class="text-xs font-medium text-[#2D4A32]"
										>{m.home_resume_action()}</button
									>
								</form>
							</div>
						</div>
					{:else}
						<a
							href="/receive?qrId={item.id}"
							class="flex items-center justify-between border-b py-3 last:border-b-0"
						>
							<div>
								<p class="text-sm font-medium">
									{item.direction === 'send'
										? m.home_pending_send({ amount: item.formattedAmount ?? m.home_open_amount() })
										: m.home_pending_receive({
												amount: item.formattedAmount ?? m.home_open_amount()
											})}
								</p>
								{#if item.note}
									<p class="text-xs text-muted-foreground">{item.note}</p>
								{/if}
								<p class="text-xs text-muted-foreground">
									{item.paymentCount === 1
										? m.home_reusable_payment_count_singular({ count: String(item.paymentCount) })
										: m.home_reusable_payment_count_plural({ count: String(item.paymentCount) })}
								</p>
							</div>
							<div class="flex items-center gap-2">
								{#if item.expiresAt}
									<p class="text-xs text-muted-foreground">
										{m.qr_expires({
											time: formatTimeRemaining(secondsLeft(item.expiresAt), getLocale())
										})}
									</p>
								{/if}
								<span
									class="inline-flex items-center rounded-full bg-green-100 px-2 py-0.5 text-xs font-medium text-green-800"
								>
									{m.home_reusable_badge()}
								</span>
								<ChevronRightIcon class="h-4 w-4 text-muted-foreground" />
							</div>
						</a>
					{/if}
				{:else if isItemExpired(item)}
					<div class="flex items-center justify-between border-b py-3 opacity-60 last:border-b-0">
						<div>
							<p class="text-sm font-medium">
								{item.direction === 'send'
									? m.home_pending_send({ amount: item.formattedAmount ?? '' })
									: m.home_pending_receive({ amount: item.formattedAmount ?? '' })}
							</p>
							{#if item.note}
								<p class="text-xs text-muted-foreground">{item.note}</p>
							{/if}
						</div>
						<p class="text-xs text-red-600">{m.home_pending_expired()}</p>
					</div>
				{:else}
					<a
						href="/{item.direction === 'send' ? 'send' : 'receive'}?qrId={item.id}"
						class="flex items-center justify-between border-b py-3 last:border-b-0"
					>
						<div>
							<p class="text-sm font-medium">
								{item.direction === 'send'
									? m.home_pending_send({ amount: item.formattedAmount ?? '' })
									: m.home_pending_receive({ amount: item.formattedAmount ?? '' })}
							</p>
							{#if item.note}
								<p class="text-xs text-muted-foreground">{item.note}</p>
							{/if}
						</div>
						<div class="flex items-center gap-2">
							{#if item.expiresAt}
								<p class="text-xs text-muted-foreground">
									{m.qr_expires({
										time: formatTimeRemaining(secondsLeft(item.expiresAt), getLocale())
									})}
								</p>
							{/if}
							<ChevronRightIcon class="h-4 w-4 text-muted-foreground" />
						</div>
					</a>
				{/if}
			{/each}
		</div>
	{/if}

	<!-- Recent transactions -->
	<div class="mb-2.5 flex items-center justify-between">
		<span class="font-serif text-base">{m.home_recent()}</span>
		{#if data.recentTransactions.length > 0}
			<button class="text-sm font-medium text-[#2D4A32]" onclick={() => goto('/history')}>
				{m.home_see_all()}
			</button>
		{/if}
	</div>

	{#if data.recentTransactions.length === 0}
		<Card class="rounded-2xl bg-muted p-5 text-center text-sm text-muted-foreground">
			{m.home_empty_state()}
		</Card>
	{:else}
		<div class="space-y-0">
			{#each data.recentTransactions as tx (tx.id)}
				<div class="flex items-center justify-between border-b py-3 last:border-b-0">
					<div>
						<p class="text-sm font-medium">{tx.otherName}</p>
						{#if tx.note}
							<p class="text-xs text-muted-foreground">{tx.note}</p>
						{/if}
					</div>
					<div class="text-right">
						<p class="text-sm font-medium {tx.amount > 0 ? 'text-green-700' : 'text-foreground'}">
							{tx.formattedAmount}
						</p>
						<p class="text-xs text-muted-foreground">{timeAgo(tx.createdAt)}</p>
					</div>
				</div>
			{/each}
		</div>
	{/if}
</div>
