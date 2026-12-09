import type { BetterAuthPluginDBSchema } from "../plugin";

/**
 * The `reservation` table, for a plugin's `schema`. A plugin whose endpoints
 * call `internalAdapter.acquireReservation` declares it, so deployments that
 * use the plugin get the table from `migrate` and `generate`:
 *
 * ```ts
 * import { reservationTable } from "@better-auth/core/db";
 *
 * const myPlugin = () =>
 *   ({ id: "my-plugin", schema: { ...reservationTable } }) satisfies BetterAuthPlugin;
 * ```
 *
 * Better Auth owns its definition: the table name and columns follow the
 * `reservation` option, whichever plugins declare it.
 */
export const reservationTable = {
	reservation: {
		fields: {
			key: { type: "string", required: true },
			expiresAt: { type: "date", required: true, index: true },
		},
		// A table-level index, because the MongoDB adapter waits for these to
		// exist before inserting, and the key is the first-writer-wins gate.
		indexes: [{ fields: ["key"], unique: true }],
	},
} satisfies BetterAuthPluginDBSchema;
