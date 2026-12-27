import { betterAuth } from "better-auth";
import { haveIBeenPwned } from "better-auth/plugins";

export const auth = betterAuth({
	plugins: [haveIBeenPwned()],
});
