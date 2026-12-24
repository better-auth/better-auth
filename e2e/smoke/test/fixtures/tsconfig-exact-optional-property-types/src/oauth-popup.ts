import { betterAuth } from "better-auth";
import { oauthPopup } from "better-auth/plugins";

export const auth = betterAuth({
	plugins: [oauthPopup()],
});
