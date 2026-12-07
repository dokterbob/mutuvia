// SPDX-License-Identifier: AGPL-3.0-or-later

import { fail } from '@sveltejs/kit';
import { db } from '#lib/server/db.js';
import { appUsers } from '#lib/server/schema.js';
import { eq } from 'drizzle-orm';
import type { PageServerLoad, Actions } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	const user = locals.user!;
	return {
		appUser: locals.appUser!,
		credentials: {
			email: user.email,
			emailVerified: user.emailVerified,
			phoneNumber: user.phoneNumber ?? null,
			phoneNumberVerified: user.phoneNumberVerified ?? false
		}
	};
};

export const actions: Actions = {
	updateName: async ({ request, locals }) => {
		const data = await request.formData();
		const displayName = (data.get('displayName') as string)?.trim();

		if (!displayName || displayName.length < 2 || displayName.length > 40) {
			return fail(400, { error: 'Display name must be 2–40 characters.' });
		}

		await db.update(appUsers).set({ displayName }).where(eq(appUsers.id, locals.appUser!.id));

		return { saved: true };
	}
};
