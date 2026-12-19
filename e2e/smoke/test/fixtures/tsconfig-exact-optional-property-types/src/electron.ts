import { electron } from "@better-auth/electron";
import { betterAuth } from "better-auth";

export const auth = betterAuth({
	plugins: [electron()],
});
