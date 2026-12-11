import { APIError } from "@better-auth/core/error";

export type RevocationGeneration = { epoch: string; seq: number };

type SessionTokenState = {
	userId: string;
	expiresAt: number;
	createdAt: number;
	revocation: RevocationGeneration | null | undefined;
};

type TrackedSessionToken = SessionTokenState & { pendingUpdates: number };

export function createSessionTokenTracker(capacity: number) {
	const entries = new Map<string, TrackedSessionToken>();
	const idle = new Set<string>();

	function forget(token: string) {
		idle.delete(token);
		entries.delete(token);
	}

	return {
		get: (token: string) => entries.get(token),
		delete: forget,
		entries: () => entries.entries(),
		track(token: string, state: SessionTokenState, updating = false) {
			const existing = entries.get(token);
			if (!existing && entries.size >= capacity) {
				const oldest = idle.values().next().value;
				if (oldest === undefined) {
					if (updating) {
						throw new APIError("SERVICE_UNAVAILABLE", {
							message: "Too many concurrent session updates. Try again.",
						});
					}
					return;
				}
				forget(oldest);
			}

			const entry = Object.assign(existing ?? { pendingUpdates: 0 }, state);
			if (updating) entry.pendingUpdates++;
			entries.set(token, entry);
			idle.delete(token);
			if (!entry.pendingUpdates) idle.add(token);
			return entry;
		},
		finishUpdate(token: string, entry: TrackedSessionToken) {
			entry.pendingUpdates--;
			if (!entry.pendingUpdates && entries.get(token) === entry)
				idle.add(token);
		},
	};
}
