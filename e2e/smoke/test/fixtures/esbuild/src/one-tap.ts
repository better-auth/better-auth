import { betterAuth } from "better-auth";
import { oneTap } from "better-auth/plugins/one-tap";

export const auth = betterAuth({ plugins: [oneTap()] });
