import { __getBetterAuthGlobal } from "../context/global";
import { getCurrentRequestState } from "../context/request-state";

export interface SessionAuthentication {
	unroundedCreatedAt?: Date | undefined;
}

async function getNewAuthenticationSessions(): Promise<Map<
	string,
	SessionAuthentication
> | null> {
	const store = await getCurrentRequestState().catch(() => null);
	if (!store) return null;
	// Separately bundled copies of core must use the same request-state key.
	const key = (__getBetterAuthGlobal().newAuthenticationSessions ??= {});
	let sessions: Map<string, SessionAuthentication> | undefined = store.get(key);
	if (!sessions) {
		sessions = new Map();
		store.set(key, sessions);
	}
	return sessions;
}

export async function recordSessionAuthentication(
	token: string,
	authentication: SessionAuthentication,
) {
	(await getNewAuthenticationSessions())?.set(token, authentication);
}

export async function getSessionAuthentication(token: string) {
	return (await getNewAuthenticationSessions())?.get(token);
}
