import { betterAuth } from "better-auth";

export const auth = betterAuth({
	socialProviders: {
		discord: { clientId: "discord", clientSecret: "discord" },
		github: { clientId: "github", clientSecret: "github" },
		google: { clientId: "google", clientSecret: "google" },
	},
});
