import { stripe } from "@better-auth/stripe";
import { betterAuth } from "better-auth";
import { Stripe } from "stripe";

export const auth = betterAuth({
	plugins: [
		stripe({
			stripeClient: new Stripe("sk_test_"),
			stripeWebhookSecret: "whsec_test",
		}),
	],
});
