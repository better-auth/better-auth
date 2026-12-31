import { betterAuth } from "better-auth";
import { siwe } from "better-auth/plugins";

export const auth = betterAuth({
	plugins: [
		siwe({
			domain: "example.com",
			getNonce: async () => "testnonce",
			verifyMessage: async () => true,
		}),
	],
});
