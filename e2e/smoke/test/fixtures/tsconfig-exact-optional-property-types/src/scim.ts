/**
 * @see https://github.com/better-auth/better-auth/issues/13352
 */

import { scim } from "@better-auth/scim";
import { betterAuth } from "better-auth";

export const auth = betterAuth({
	plugins: [scim({ connections: [] })],
});

export const authWithManagedConnections = betterAuth({
	plugins: [
		scim({
			connections: [],
			managedConnections: {
				credentialHashSecret: "at-least-32-characters-long-secret",
			},
		}),
	],
});
