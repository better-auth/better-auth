import { cimd } from "@better-auth/cimd";
import { oauthProvider } from "@better-auth/oauth-provider";
import { betterAuth } from "better-auth";

export const auth = betterAuth({
	plugins: [
		oauthProvider({
			loginPage: "/login",
			consentPage: "/consent",
		}),
		cimd({
			fetchClientMetadataResource: async () => new Response("{}"),
		}),
	],
});
