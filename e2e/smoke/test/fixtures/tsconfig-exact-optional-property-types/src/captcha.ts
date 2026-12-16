import { betterAuth } from "better-auth";
import { captcha } from "better-auth/plugins";

export const auth = betterAuth({
	plugins: [
		captcha({
			provider: "google-recaptcha",
			secretKey: "test-secret-key",
		}),
	],
});
