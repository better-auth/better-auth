import type { GenericEndpointContext } from "better-auth";
import type { ReauthenticationRecord } from "better-auth/api";
import {
	APIError,
	REAUTHENTICATION_ERROR_CODES,
	reauthenticationRecordSchema,
} from "better-auth/api";
import * as z from "zod";
import { REAUTHENTICATION_CLOCK_SKEW_MS } from "./constants";
import { safeJsonParse } from "./utils";

export const SSO_REAUTHENTICATION_STATE_KEY = "ssoReauthentication";

const samlReauthenticationSchema = z.object({
	record: reauthenticationRecordSchema,
	account: z.object({ providerId: z.string(), accountId: z.string() }),
	authenticatedAt: z.number(),
	callbackURL: z.string(),
	errorURL: z.string(),
});

/** A verified SAML reauthentication waiting for the browser that started it. */
export type SAMLReauthentication = z.infer<typeof samlReauthenticationSchema>;

export function parseSAMLReauthentication(
	value: string,
): SAMLReauthentication | null {
	try {
		return (
			samlReauthenticationSchema.safeParse(safeJsonParse(value)).data ?? null
		);
	} catch {
		return null;
	}
}

export function parseReauthenticationRecord(
	value: unknown,
): ReauthenticationRecord | null {
	return reauthenticationRecordSchema.safeParse(value).data ?? null;
}

/**
 * Refuses an authentication that happened before the reauthentication started,
 * such as an IdP session that was reused without asking the user.
 */
export function assertRecentAuthentication(
	record: ReauthenticationRecord,
	authenticatedAt: number,
): Date {
	// Written so that a missing time (NaN) is refused too.
	const isRecent =
		authenticatedAt >= record.startedAt - REAUTHENTICATION_CLOCK_SKEW_MS &&
		authenticatedAt <= Date.now() + REAUTHENTICATION_CLOCK_SKEW_MS;
	if (!isRecent) {
		throw APIError.from(
			"FORBIDDEN",
			REAUTHENTICATION_ERROR_CODES.REAUTHENTICATION_NOT_FRESH,
		);
	}
	return new Date(authenticatedAt);
}

/** Refuses an SSO account that is not already linked to the expected user. */
export async function assertReauthenticatedAccount(
	ctx: GenericEndpointContext,
	record: ReauthenticationRecord,
	account: { providerId: string; accountId: string },
) {
	const linked = await ctx.context.internalAdapter.findAccountByKey(account);
	if (!linked || String(linked.userId) !== record.userId) {
		throw APIError.from(
			"FORBIDDEN",
			REAUTHENTICATION_ERROR_CODES.REAUTHENTICATION_ACCOUNT_MISMATCH,
		);
	}
	return account;
}
