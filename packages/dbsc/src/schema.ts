import type { BetterAuthPluginDBSchema } from "@better-auth/core/db";

export const schema = {
	session: {
		fields: {
			/**
			 * Whether the session is bound to a key on the device that signed in:
			 *
			 * - `"pending"`: not bound yet. The browser may still register a key
			 *   during the session's first 5 minutes.
			 * - `"bound"`: the browser registered a key. The session is accepted
			 *   only together with a valid bound cookie.
			 * - `"none"`: the session will not be bound, because the browser did
			 *   not register in time or the session was created by impersonation.
			 *
			 * Sessions created before the plugin was added have no value and are
			 * treated as `"pending"`.
			 */
			deviceBinding: {
				type: ["pending", "bound", "none"],
				required: false,
				input: false,
			},
		},
	},
} satisfies BetterAuthPluginDBSchema;
