import { betterAuth } from "better-auth";
import {
	admin,
	anonymous,
	bearer,
	customSession,
	deviceAuthorization,
	lastLoginMethod,
	multiSession,
	oAuthProxy,
	oneTap,
	openAPI,
	twoFactor,
} from "better-auth/plugins";

export const auth = betterAuth({
	plugins: [
		anonymous(),
		twoFactor(),
		openAPI(),
		bearer(),
		admin(),
		multiSession(),
		oAuthProxy(),
		oneTap(),
		customSession(async (session) => session),
		deviceAuthorization(),
		lastLoginMethod(),
	],
});
