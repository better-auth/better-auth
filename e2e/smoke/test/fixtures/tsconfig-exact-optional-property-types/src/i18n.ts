import { i18n } from "@better-auth/i18n";
import { betterAuth } from "better-auth";

export const auth = betterAuth({
	plugins: [
		i18n({
			translations: {
				en: { USER_NOT_FOUND: "User not found" },
			},
		}),
	],
});
