import { scim } from "@better-auth/scim";
import { betterAuth } from "better-auth";

export const auth = betterAuth({
	plugins: [scim({ connections: [] })],
});
