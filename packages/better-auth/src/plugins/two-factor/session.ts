import type {
	BetterAuthOptions,
	GenericEndpointContext,
} from "@better-auth/core";
import type { DBFieldAttribute, Session, User } from "@better-auth/core/db";
import { isSessionOutsideStore } from "../../api/state/session-source";
import { setSessionCookie } from "../../cookies";

function getSessionDefaultFieldNames(options: BetterAuthOptions): Set<string> {
	let fields: Record<string, DBFieldAttribute> = {
		...(options.session?.additionalFields ?? {}),
	};
	for (const plugin of options.plugins ?? []) {
		if (plugin.schema?.session?.fields) {
			fields = {
				...fields,
				...plugin.schema.session.fields,
			};
		}
	}
	const names = new Set<string>();
	for (const [key, field] of Object.entries(fields)) {
		if (field?.defaultValue !== undefined) {
			names.add(key);
		}
	}
	return names;
}

export async function replaceSession(
	ctx: GenericEndpointContext,
	session: Session,
	user: User,
) {
	// No row to replace, and a stored session in its place would outlive the
	// credential that authenticated the request.
	if (await isSessionOutsideStore(session.token)) {
		return session;
	}
	// Omit session additional fields that declare defaults so rotated sessions
	// receive fresh default values (including unique generated fields) while
	// still preserving non-defaulted fields and original createdAt.
	const defaultFieldNames = getSessionDefaultFieldNames(ctx.context.options);
	const carriedSession = Object.fromEntries(
		Object.entries(session).filter(([key]) => !defaultFieldNames.has(key)),
	);
	const newSession = await ctx.context.internalAdapter.createSession(
		user.id,
		false,
		carriedSession,
	);
	await setSessionCookie(ctx, {
		session: newSession,
		user,
	});
	await ctx.context.internalAdapter.deleteSession(session.token);
	return newSession;
}
