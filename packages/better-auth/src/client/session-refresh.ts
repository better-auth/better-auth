import type { BetterAuthClientOptions } from "@better-auth/core";
import type { WritableAtom } from "nanostores";
import { getGlobalBroadcastChannel } from "./broadcast-channel";
import { getGlobalFocusManager } from "./focus-manager";
import { getGlobalOnlineManager } from "./online-manager";

const now = () => Math.floor(Date.now() / 1000);

/**
 * Rate limit: don't refetch on focus if a session request was made within this many seconds
 */
const FOCUS_REFETCH_RATE_LIMIT_SECONDS = 5;
const SIGNAL_REFETCH_MAX_WAIT_MS = 1_000;

export interface SessionRefreshOptions {
	fetchSession: () => Promise<void>;
	shouldPollSession?: () => boolean;
	sessionSignal: WritableAtom<boolean>;
	options?: BetterAuthClientOptions | undefined;
}

interface SessionRefreshState {
	isInitialized: boolean;
	lastSessionRequest: number;
	pollInterval?: ReturnType<typeof setInterval> | undefined;
	unsubscribeBroadcast?: (() => void) | undefined;
	unsubscribeFocus?: (() => void) | undefined;
	unsubscribeOnline?: (() => void) | undefined;
	unsubscribeSignal?: (() => void) | undefined;
	cleanupBroadcastSetup?: (() => void) | undefined;
	cleanupFocusSetup?: (() => void) | undefined;
	cleanupOnlineSetup?: (() => void) | undefined;
}

export function createSessionRefreshManager(opts: SessionRefreshOptions) {
	const {
		fetchSession,
		shouldPollSession = () => true,
		sessionSignal,
		options = {},
	} = opts;

	const refetchInterval = options.sessionOptions?.refetchInterval ?? 0;
	const refetchOnWindowFocus =
		options.sessionOptions?.refetchOnWindowFocus ?? true;
	const refetchWhenOffline =
		options.sessionOptions?.refetchWhenOffline ?? false;

	const state: SessionRefreshState = {
		isInitialized: false,
		lastSessionRequest: 0,
	};

	const shouldRefetch = (): boolean => {
		return refetchWhenOffline || getGlobalOnlineManager().isOnline;
	};

	const triggerRefetch = (
		event?:
			| {
					event?: "poll" | "visibilitychange" | "storage";
			  }
			| undefined,
	) => {
		if (!shouldRefetch()) return;

		if (event?.event === "storage") {
			void fetchSession();
			return;
		}

		if (event?.event === "poll") {
			state.lastSessionRequest = now();
			void fetchSession();
			return;
		}

		if (event?.event === "visibilitychange") {
			const timeSinceLastRequest = now() - state.lastSessionRequest;
			if (timeSinceLastRequest < FOCUS_REFETCH_RATE_LIMIT_SECONDS) {
				return;
			}
			state.lastSessionRequest = now();
			void fetchSession();
			return;
		}

		void fetchSession();
	};

	const broadcastSessionUpdate = (
		trigger: "signout" | "getSession" | "updateUser",
	) => {
		getGlobalBroadcastChannel().post({
			event: "session",
			data: { trigger },
			clientId: Math.random().toString(36).substring(7),
		});
	};

	const setupPolling = () => {
		if (refetchInterval && refetchInterval > 0) {
			state.pollInterval = setInterval(() => {
				if (shouldPollSession()) {
					triggerRefetch({ event: "poll" });
				}
			}, refetchInterval * 1000);
		}
	};

	const setupBroadcast = () => {
		state.unsubscribeBroadcast = getGlobalBroadcastChannel().subscribe(() => {
			triggerRefetch({ event: "storage" });
		});
	};

	const setupFocusRefetch = () => {
		if (!refetchOnWindowFocus) return;

		state.unsubscribeFocus = getGlobalFocusManager().subscribe(() => {
			triggerRefetch({ event: "visibilitychange" });
		});
	};

	const setupOnlineRefetch = () => {
		state.unsubscribeOnline = getGlobalOnlineManager().subscribe((online) => {
			if (online) {
				triggerRefetch({ event: "visibilitychange" });
			}
		});
	};

	let signalFetch: Promise<void> | undefined;
	let queuedSignal: ReturnType<typeof setTimeout> | undefined;

	const runSignalFetch = () => {
		clearTimeout(queuedSignal);
		queuedSignal = undefined;
		const request = fetchSession();
		signalFetch = request;

		const settle = () => {
			if (signalFetch !== request) return;
			signalFetch = undefined;
			if (queuedSignal !== undefined) runSignalFetch();
		};
		void request.then(settle, settle);
	};

	const setupSignalSubscription = () => {
		state.unsubscribeSignal = sessionSignal.listen(() => {
			if (signalFetch) {
				queuedSignal ??= setTimeout(runSignalFetch, SIGNAL_REFETCH_MAX_WAIT_MS);
				return;
			}
			runSignalFetch();
		});
	};

	const init = () => {
		if (state.isInitialized) return;
		state.isInitialized = true;

		setupSignalSubscription();
		// SSR never unmounts, so timers and process-wide listeners would pile up per request.
		if (typeof window === "undefined") return;

		setupPolling();
		setupBroadcast();
		setupFocusRefetch();
		setupOnlineRefetch();

		state.cleanupBroadcastSetup = getGlobalBroadcastChannel().setup();
		state.cleanupFocusSetup = getGlobalFocusManager().setup();
		state.cleanupOnlineSetup = getGlobalOnlineManager().setup();
	};

	const cleanup = () => {
		if (!state.isInitialized) return;

		if (state.pollInterval) {
			clearInterval(state.pollInterval);
			state.pollInterval = undefined;
		}
		if (state.unsubscribeBroadcast) {
			state.unsubscribeBroadcast();
			state.unsubscribeBroadcast = undefined;
		}
		if (state.unsubscribeFocus) {
			state.unsubscribeFocus();
			state.unsubscribeFocus = undefined;
		}
		if (state.unsubscribeOnline) {
			state.unsubscribeOnline();
			state.unsubscribeOnline = undefined;
		}
		if (state.unsubscribeSignal) {
			state.unsubscribeSignal();
			state.unsubscribeSignal = undefined;
		}
		if (state.cleanupBroadcastSetup) {
			state.cleanupBroadcastSetup();
			state.cleanupBroadcastSetup = undefined;
		}
		if (state.cleanupFocusSetup) {
			state.cleanupFocusSetup();
			state.cleanupFocusSetup = undefined;
		}
		if (state.cleanupOnlineSetup) {
			state.cleanupOnlineSetup();
			state.cleanupOnlineSetup = undefined;
		}
		state.isInitialized = false;
		state.lastSessionRequest = 0;
		clearTimeout(queuedSignal);
		queuedSignal = undefined;
		signalFetch = undefined;
	};

	return {
		init,
		cleanup,
		triggerRefetch,
		broadcastSessionUpdate,
	};
}
