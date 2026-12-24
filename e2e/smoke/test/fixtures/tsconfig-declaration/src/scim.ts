import { scim } from "@better-auth/scim";
import { betterAuth } from "better-auth";

/**
 * @see https://github.com/better-auth/better-auth/issues/13316
 *
 * Declaration emit must not produce TS4023 for SCIMDiscoveryAttribute
 * when using the SCIM plugin.
 */
export const createAuth = () =>
	betterAuth({ plugins: [scim({ connections: [] })] });
