import { __getBetterAuthGlobal } from "../context/global";
import { defineRequestState } from "../context/request-state";

// Keep the request-state key shared across separately bundled copies of core.
export function getNewAuthenticationSessions() {
	const shared = __getBetterAuthGlobal();
	shared.newAuthenticationSessions ??= defineRequestState(
		() => new Set<string>(),
	);
	return shared.newAuthenticationSessions.get().catch(() => null);
}
