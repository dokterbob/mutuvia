// SPDX-License-Identifier: AGPL-3.0-or-later
// Test stand-in for `$app/state`'s `navigating` (reactive, settable from tests).
export const navigating: { to: { url: URL } | null } = $state({ to: null });
