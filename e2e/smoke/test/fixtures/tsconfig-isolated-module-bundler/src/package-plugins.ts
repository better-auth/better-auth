import { apiKey } from "@better-auth/api-key";
import { cimd } from "@better-auth/cimd";
import { electron } from "@better-auth/electron";
import { expo } from "@better-auth/expo";
import { i18n } from "@better-auth/i18n";
import { mcp } from "@better-auth/mcp";
import { oauthProvider } from "@better-auth/oauth-provider";
import { passkey } from "@better-auth/passkey";
import { scim } from "@better-auth/scim";
import { sso } from "@better-auth/sso";
import { stripe } from "@better-auth/stripe";
import { betterAuth } from "better-auth";
import { Stripe } from "stripe";

export const auth = betterAuth({
	plugins: [
		apiKey(),
		electron(),
		expo(),
		i18n({
			translations: {
				en: { USER_NOT_FOUND: "User not found" },
			},
		}),
		mcp({
			resource: "https://example.com/mcp",
			loginPage: "/login",
			consentPage: "/consent",
		}),
		oauthProvider({
			loginPage: "/login",
			consentPage: "/consent",
		}),
		cimd({
			fetchClientMetadataResource: async () => new Response("{}"),
		}),
		passkey({
			rpID: "localhost",
			rpName: "App",
			origin: "http://localhost:3000",
		}),
		scim({ connections: [] }),
		sso(),
		stripe({
			stripeClient: new Stripe("sk_test_"),
			stripeWebhookSecret: "whsec_test",
		}),
	],
});
