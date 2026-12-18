import { betterAuth } from "better-auth";
import { genericOAuth } from "better-auth/plugins";

export const auth = betterAuth({
	plugins: [
		genericOAuth({
			config: [
				{
					providerId: "example",
					clientId: "example-client-id",
					discoveryUrl: "https://example.com/.well-known/openid-configuration",
				},
			],
		}),
	],
});
