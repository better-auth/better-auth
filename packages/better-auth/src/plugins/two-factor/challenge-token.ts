import type { GenericEndpointContext } from "@better-auth/core";
import { createHMAC } from "@better-auth/utils/hmac";
import * as z from "zod";
import type { TwoFactorOptions } from "./types";

/**
 * Prefix of the signed payload, so a value signed with the same secret for
 * another purpose, such as a session cookie, never verifies as a challenge.
 */
const SIGNATURE_CONTEXT = "two-factor-challenge";

const hmac = createHMAC("SHA-256", "base64urlnopad");

export interface TwoFactorChallenge {
	/** Identifier of the challenge's verification record. */
	identifier: string;
	/** Whether the sign-in was made with `rememberMe: false`. */
	dontRememberMe: boolean;
}

export const challengeTokenSchema = z.string().optional().meta({
	description:
		"The `challengeToken` from the sign-in response. Identifies the sign-in to complete when the two-factor cookie isn't available. Requires `returnChallengeToken` on the server.",
});

export function isChallengeTokenEnabled(ctx: GenericEndpointContext): boolean {
	const options = ctx.context.getPlugin("two-factor")?.options as
		| TwoFactorOptions
		| undefined;
	return options?.returnChallengeToken === true;
}

/**
 * Create a token that stands in for the two-factor cookie. It also carries the
 * `rememberMe` choice, which the cookie flow keeps in a second cookie that the
 * client may not have either.
 */
export async function createChallengeToken(
	secret: string,
	{ identifier, dontRememberMe }: TwoFactorChallenge,
): Promise<string> {
	const payload = `${identifier}.${dontRememberMe ? "0" : "1"}`;
	const signature = await hmac.sign(secret, `${SIGNATURE_CONTEXT}:${payload}`);
	return `${payload}.${signature}`;
}

/**
 * Read a challenge token, or return `null` when it wasn't issued by this server.
 * The caller still has to check that the challenge is live.
 */
export async function parseChallengeToken(
	secret: string,
	token: string,
): Promise<TwoFactorChallenge | null> {
	const [identifier, remember, signature, ...rest] = token.split(".");
	if (!identifier || !remember || !signature || rest.length > 0) {
		return null;
	}
	try {
		const isValid = await hmac.verify(
			secret,
			`${SIGNATURE_CONTEXT}:${identifier}.${remember}`,
			signature,
		);
		if (!isValid) return null;
	} catch {
		// The signature isn't valid base64url.
		return null;
	}
	return { identifier, dontRememberMe: remember === "0" };
}
