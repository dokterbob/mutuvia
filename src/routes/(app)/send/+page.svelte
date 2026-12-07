<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { getLocale } from '#lib/paraglide/runtime.js';
	import { flushSync } from 'svelte';
	import { browser } from '$app/environment';
	import { enhance } from '$app/forms';
	import { goto } from '$app/navigation';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import { CopyButton } from '#lib/components/ui/copy-button/index.js';
	import { Card } from '#lib/components/ui/card/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Label } from '#lib/components/ui/label/index.js';
	import * as Select from '#lib/components/ui/select/index.js';
	import ArrowLeftIcon from '@lucide/svelte/icons/arrow-left';
	import QrCodeIcon from '@lucide/svelte/icons/qr-code';
	import ShareIcon from '@lucide/svelte/icons/share';
	import XIcon from '@lucide/svelte/icons/x';
	import QRCode from 'qrcode';
	import { formatTimeRemaining, remainingSeconds } from '#lib/format-time.js';
	import { qrExpiryLabel } from '#lib/qr-expiry-labels.js';
	import { now } from '#lib/now.svelte.js';
	import AdvancedOptions from '#lib/components/advanced-options.svelte';
	import { sseManager } from '#lib/sse-client.js';
	import { subscribeToPush } from '#lib/push-subscribe.js';

	let { data, form } = $props();

	type SendStep = 'consent' | 'amount' | 'qr' | 'done' | 'declined';
	let step = $state<SendStep>(data.needsConsent ? 'consent' : 'amount');

	let amount = $state('');
	let note = $state('');
	let expiryPreset = $state('');
	let showAdvanced = $state(false);
	$effect(() => {
		if (!expiryPreset) {
			expiryPreset = data.expiryOptions.find((o) => o.isDefault)?.key ?? '';
		}
	});
	let selectedExpiryOption = $derived(data.expiryOptions.find((o) => o.key === expiryPreset));
	let qrDataUrl = $state('');
	let qrId = $state('');
	let expiresAt = $state('');
	// Set when resuming a QR the server already reports as expired.
	let resumedExpired = $state(false);
	// Live countdown off the shared clock — only ticks while a QR with an
	// expiry is shown (`now.current` isn't read otherwise).
	let secondsLeft = $derived(expiresAt ? remainingSeconds(expiresAt, now.current) : 0);
	let isExpired = $derived(resumedExpired || (step === 'qr' && !!expiresAt && secondsLeft <= 0));
	let completedName = $state('');
	let completedAmount = $state('');
	let qrUrl = $state('');
	let consentLoading = $state(false);
	let createQrLoading = $state(false);
	let cancelLoading = $state(false);
	let cancelDialogOpen = $state(false);
	let canShare = $derived(browser && typeof navigator.share === 'function');
	let currencyFormatter = $derived(
		new Intl.NumberFormat(getLocale(), { style: 'currency', currency: data.unitCode })
	);
	let currencySymbol = $derived(
		currencyFormatter.formatToParts(0).find((p) => p.type === 'currency')?.value ?? data.unitCode
	);
	let fractionDigits = $derived(currencyFormatter.resolvedOptions().maximumFractionDigits ?? 2);
	let amountStep = $derived(Math.pow(10, -fractionDigits));
	let amountPlaceholder = $derived((0).toFixed(fractionDigits));
	let shareDescription = $state('');

	$effect(() => {
		if (form?.consented) {
			step = 'amount';
		}
		if (form?.qrUrl) {
			shareDescription = form.shareDescription ?? '';
			generateQr(form.qrUrl, form.qrId, form.expiresAt);
		}
	});

	$effect(() => {
		if (!data.resumeQr) return;
		if (data.resumeQr.isExpired) {
			resumedExpired = true;
			step = 'qr';
		} else {
			shareDescription = data.resumeQr.shareDescription ?? '';
			generateQr(data.resumeQr.qrUrl, data.resumeQr.qrId, data.resumeQr.expiresAt);
		}
	});

	async function generateQr(url: string, id: string, expires: string) {
		qrUrl = url;
		qrDataUrl = await QRCode.toDataURL(url, { width: 280, margin: 2, color: { dark: '#2D4A32' } });
		qrId = id;
		expiresAt = expires;
		step = 'qr';
		// Best-effort: prompt for push notifications so the user is notified
		// when their QR is scanned, even if the app is backgrounded.
		subscribeToPush().catch((err) => console.warn('[push] subscribeToPush failed:', err));
	}

	async function shareLink() {
		try {
			await navigator.share({ text: shareDescription, url: qrUrl });
			goto('/home');
		} catch {
			// user cancelled or share failed — stay on QR screen
		}
	}

	// SSE: subscribe when QR is active, auto-cleans on completion, expiry, or unmount
	$effect(() => {
		if (step !== 'qr' || !qrId || isExpired) return;
		const id = qrId;
		return sseManager.on({
			onQrCompleted: (e) => {
				if (e.qrId !== id) return;
				completedName = e.otherName;
				completedAmount = e.formattedAmount;
				step = 'done';
			},
			onQrDeclined: (e) => {
				if (e.qrId !== id) return;
				step = 'declined';
			}
		});
	});
</script>

<div class="flex min-h-dvh flex-col px-6 pt-14 pb-8">
	<!-- Consent step -->
	{#if step === 'consent'}
		<h1 class="mb-4 font-serif text-2xl font-semibold">{m.send_consent_title()}</h1>
		<p class="mb-3 text-sm leading-relaxed text-muted-foreground">{m.send_consent_body1()}</p>
		<p class="mb-3 text-sm leading-relaxed text-muted-foreground">{m.send_consent_body2()}</p>
		<p class="mb-6 text-sm leading-relaxed text-muted-foreground">{m.send_consent_body3()}</p>
		<div class="flex-1"></div>
		<form
			method="POST"
			action="?/consent"
			use:enhance={() => {
				flushSync(() => {
					consentLoading = true;
				});
				return async ({ update }) => {
					try {
						await update();
					} finally {
						flushSync(() => {
							consentLoading = false;
						});
					}
				};
			}}
		>
			<Button
				type="submit"
				loading={consentLoading}
				class="w-full rounded-xl bg-[#2D4A32] py-6 text-base text-white hover:bg-[#3D6145]"
			>
				{m.send_consent_cta()}
			</Button>
		</form>
		<Button
			variant="ghost"
			class="mt-2 w-full text-sm text-muted-foreground"
			onclick={() => goto('/home')}
		>
			{m.send_consent_cancel()}
		</Button>
	{/if}

	<!-- Amount step -->
	{#if step === 'amount'}
		<h1 class="mb-4 font-serif text-2xl font-semibold">{m.home_send()}</h1>

		<form
			method="POST"
			action="?/createQr"
			use:enhance={() => {
				flushSync(() => {
					createQrLoading = true;
				});
				return async ({ update }) => {
					try {
						await update({ reset: false });
					} finally {
						flushSync(() => {
							createQrLoading = false;
						});
					}
				};
			}}
		>
			<Label class="mb-2 text-sm text-muted-foreground">{m.send_amount_label()}</Label>
			<div class="mb-4 flex items-center gap-2">
				<span class="text-2xl font-medium text-muted-foreground">{currencySymbol}</span>
				<Input
					name="amount"
					type="number"
					step={amountStep}
					min={amountStep}
					placeholder={amountPlaceholder}
					bind:value={amount}
					class="h-14 font-serif text-3xl font-semibold"
				/>
			</div>

			<Label class="mb-2 text-sm text-muted-foreground">Note</Label>
			<textarea
				name="note"
				maxlength="120"
				placeholder={m.send_note_placeholder()}
				bind:value={note}
				class="mb-1 w-full rounded-lg border bg-background px-3 py-2.5 text-sm outline-none focus:border-[#2D4A32]"
				rows="2"
			></textarea>
			<p class="mb-1 text-right text-xs text-muted-foreground">{note.length}/120</p>

			<AdvancedOptions class="mt-3 mb-6" bind:open={showAdvanced}>
				<Label class="mb-2 block text-sm text-muted-foreground">{m.qr_expiry_label()}</Label>
				<Select.Root type="single" name="expiryPreset" bind:value={expiryPreset}>
					<Select.Trigger class="w-full">
						{selectedExpiryOption ? qrExpiryLabel(selectedExpiryOption, getLocale()) : ''}
					</Select.Trigger>
					<Select.Content>
						{#each data.expiryOptions as option (option.key)}
							<Select.Item value={option.key} label={qrExpiryLabel(option, getLocale())}>
								{qrExpiryLabel(option, getLocale())}
							</Select.Item>
						{/each}
					</Select.Content>
				</Select.Root>
			</AdvancedOptions>

			{#if form?.error}
				<p class="mb-3 text-sm text-red-600">{form.error}</p>
			{/if}

			<div class="flex-1"></div>
			<Button
				type="submit"
				loading={createQrLoading}
				class="w-full rounded-xl bg-[#2D4A32] py-6 text-base text-white hover:bg-[#3D6145] disabled:opacity-40"
				disabled={!amount || parseFloat(amount) <= 0}
			>
				<QrCodeIcon class="mr-2 h-5 w-5" />
				{m.send_cta()}
			</Button>
			<Button
				variant="ghost"
				class="mt-2 w-full text-sm text-muted-foreground"
				onclick={() => goto('/home')}
			>
				<ArrowLeftIcon class="mr-1 h-3 w-3" />
				{m.consent_back()}
			</Button>
		</form>
	{/if}

	<!-- QR step -->
	{#if step === 'qr'}
		<div class="flex flex-1 flex-col items-center justify-center text-center">
			{#if isExpired}
				<Card class="rounded-2xl bg-muted p-8">
					<p class="text-muted-foreground">{m.send_qr_expired()}</p>
				</Card>
				<Button
					class="mt-4 w-full rounded-xl bg-[#2D4A32] py-6 text-white"
					onclick={() => goto('/home')}
				>
					<ArrowLeftIcon class="mr-2 h-4 w-4" />
					{m.send_back_home()}
				</Button>
			{:else}
				<p class="mb-4 text-sm text-muted-foreground">{m.send_qr_caption()}</p>
				{#if qrDataUrl}
					<img src={qrDataUrl} alt="QR Code" class="mb-4 rounded-2xl" width="280" height="280" />
				{/if}
				{#if qrUrl}
					<p class="mb-2 max-w-[280px] truncate text-xs text-muted-foreground">{qrUrl}</p>
					<div class="mb-4 flex gap-2">
						<CopyButton text={qrUrl} variant="outline" class="flex-1 rounded-xl text-sm">
							{m.qr_copy_link()}
						</CopyButton>
						{#if canShare}
							<Button variant="outline" class="flex-1 rounded-xl text-sm" onclick={shareLink}>
								<ShareIcon class="mr-2 h-4 w-4" />
								{m.qr_share()}
							</Button>
						{/if}
					</div>
				{/if}
				<p class="mb-6 text-sm text-muted-foreground">
					{m.qr_expires({ time: formatTimeRemaining(secondsLeft, getLocale()) })}
				</p>
				<div class="flex flex-col items-center gap-2">
					<Button variant="outline" class="rounded-xl" onclick={() => goto('/home')}>
						<XIcon class="mr-2 h-4 w-4" />
						{m.qr_close()}
					</Button>
					<Button
						type="button"
						variant="ghost"
						class="text-sm text-muted-foreground"
						onclick={() => (cancelDialogOpen = true)}
					>
						{m.send_cancel()}
					</Button>
					<Dialog.Dialog bind:open={cancelDialogOpen}>
						<Dialog.DialogContent showCloseButton={false}>
							<Dialog.DialogHeader>
								<Dialog.DialogTitle>{m.cancel_confirm_title()}</Dialog.DialogTitle>
								<Dialog.DialogDescription>{m.cancel_confirm_body()}</Dialog.DialogDescription>
							</Dialog.DialogHeader>
							<Dialog.DialogFooter>
								<Dialog.DialogClose>
									{#snippet child({ props })}
										<Button variant="outline" {...props}>{m.cancel_confirm_dismiss()}</Button>
									{/snippet}
								</Dialog.DialogClose>
								<form
									method="POST"
									action="?/cancel"
									use:enhance={() => {
										flushSync(() => {
											cancelLoading = true;
										});
										return async ({ update }) => {
											try {
												await update();
											} finally {
												flushSync(() => {
													cancelLoading = false;
												});
											}
										};
									}}
								>
									<input type="hidden" name="qrId" value={qrId} />
									<Button type="submit" loading={cancelLoading} variant="destructive">
										{m.cancel_confirm_yes()}
									</Button>
								</form>
							</Dialog.DialogFooter>
						</Dialog.DialogContent>
					</Dialog.Dialog>
				</div>
			{/if}
		</div>
	{/if}

	<!-- Declined step -->
	{#if step === 'declined'}
		<div class="flex flex-1 flex-col items-center justify-center text-center">
			<div class="mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-red-100 text-3xl">
				✕
			</div>
			<p class="mb-6 text-lg font-medium">{m.send_declined()}</p>
			<Button class="w-full rounded-xl bg-[#2D4A32] py-6 text-white" onclick={() => goto('/home')}>
				{m.send_back_home()}
			</Button>
		</div>
	{/if}

	<!-- Done step -->
	{#if step === 'done'}
		<div class="flex flex-1 flex-col items-center justify-center text-center">
			<div
				class="mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-green-100 text-3xl"
			>
				✓
			</div>
			<p class="mb-6 text-lg font-medium">
				{m.send_done({ amount: completedAmount, name: completedName })}
			</p>
			<Button class="w-full rounded-xl bg-[#2D4A32] py-6 text-white" onclick={() => goto('/home')}>
				{m.send_back_home()}
			</Button>
		</div>
	{/if}
</div>
