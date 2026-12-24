import type {
	BetterAuthClientOptions,
	ClientAtomListener,
} from "@better-auth/core";
import { createFetch } from "@better-fetch/fetch";
import { defu } from "defu";
import type { WritableAtom } from "nanostores";
import { getBaseURL } from "../utils/url";
import { redirectPlugin } from "./fetch-plugins";
import { parseJSON } from "./parser";
import type { SessionData } from "./session-atom";
import { getSessionAtom, hydrateSessionAtom } from "./session-atom";

const resolvePublicAuthUrl = (basePath?: string) => {
	if (typeof process === "undefined") return undefined;
	const path = basePath ?? "/api/auth";

	if (process.env.NEXT_PUBLIC_AUTH_URL) return process.env.NEXT_PUBLIC_AUTH_URL;

	if (typeof window === "undefined") {
		if (process.env.NEXTAUTH_URL) {
			try {
				return process.env.NEXTAUTH_URL;
			} catch {}
		}

		if (process.env.VERCEL_URL) {
			try {
				const protocol = process.env.VERCEL_URL.startsWith("http")
					? ""
					: "https://";
				const url = new URL(`${protocol}${process.env.VERCEL_URL}`);
				return `${url.origin}${path}`;
			} catch {
				// ignore invalid Vercel URL
			}
		}
	}
	return undefined;
};

export const matchesSessionSignal = (path: string) =>
	path === "/sign-out" ||
	path === "/update-user" ||
	path === "/update-session" ||
	path === "/sign-up/email" ||
	path === "/sign-in/email" ||
	path === "/delete-user" ||
	path === "/verify-email" ||
	path === "/revoke-sessions" ||
	path === "/revoke-session" ||
	path === "/revoke-other-sessions" ||
	path === "/change-email" ||
	path === "/change-password";

function isAbortError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"name" in error &&
		error.name === "AbortError"
	);
}

function hasAbortedSignal(value: unknown): boolean {
	if (typeof value !== "object" || value === null || !("signal" in value)) {
		return false;
	}
	const { signal } = value;
	return (
		typeof signal === "object" &&
		signal !== null &&
		"aborted" in signal &&
		signal.aborted === true
	);
}

export const getClientConfig = (
	options?: BetterAuthClientOptions | undefined,
	loadEnv?: boolean | undefined,
) => {
	/* check if the credentials property is supported. Useful for cf workers */
	const isCredentialsSupported = "credentials" in Request.prototype;
	const baseURL =
		getBaseURL(options?.baseURL, options?.basePath, undefined, loadEnv) ??
		resolvePublicAuthUrl(options?.basePath) ??
		"/api/auth";
	const pluginsFetchPlugins =
		options?.plugins
			?.flatMap((plugin) => plugin.fetchPlugins)
			.filter((pl) => pl !== undefined) || [];
	const lifeCyclePlugin = {
		id: "lifecycle-hooks",
		name: "lifecycle-hooks",
		hooks: {
			onSuccess: options?.fetchOptions?.onSuccess,
			onError: options?.fetchOptions?.onError,
			onRequest: options?.fetchOptions?.onRequest,
			onResponse: options?.fetchOptions?.onResponse,
		},
	};
	const {
		onSuccess: _onSuccess,
		onError: _onError,
		onRequest: _onRequest,
		onResponse: _onResponse,
		...restOfFetchOptions
	} = options?.fetchOptions || {};
	const $fetch = createFetch({
		baseURL,
		...(isCredentialsSupported ? { credentials: "include" } : {}),
		method: "GET",
		jsonParser(text) {
			if (!text) {
				return null as any;
			}
			return parseJSON(text, {
				strict: false,
			});
		},
		// Convert network failures to a standard error response so better-fetch
		// resolves { data: null, error } and runs onError/retry hooks, while
		// keeping caller-initiated aborts as rejections.
		customFetchImpl: async (input, init) => {
			try {
				return await fetch(input, init);
			} catch (error) {
				if (
					hasAbortedSignal(init) ||
					hasAbortedSignal(input) ||
					isAbortError(error)
				) {
					throw error;
				}
				return Response.error();
			}
		},
		...restOfFetchOptions,
		plugins: [
			lifeCyclePlugin,
			...(restOfFetchOptions.plugins || []),
			...(options?.disableDefaultFetchPlugins ? [] : [redirectPlugin]),
			...pluginsFetchPlugins,
		],
	});
	const { $sessionSignal, session, broadcastSessionUpdate } = getSessionAtom(
		$fetch,
		options,
	);

	let hasHydrated = false;
	const hydrateSession = (sessionData: SessionData | null) => {
		if (hasHydrated || sessionData === null) return;
		hasHydrated = true;
		hydrateSessionAtom(session, sessionData);
	};

	const plugins = options?.plugins || [];
	let pluginsActions = {} as Record<string, any>;
	const pluginsAtoms = {
		$sessionSignal,
		session,
	} as Record<string, WritableAtom<any>>;
	const pluginPathMethods: Record<string, "POST" | "GET"> = {
		"/sign-out": "POST",
		"/revoke-sessions": "POST",
		"/revoke-other-sessions": "POST",
		"/delete-user": "POST",
	};
	const atomListeners: ClientAtomListener[] = [
		{
			signal: "$sessionSignal",
			matcher: matchesSessionSignal,
			callback(path) {
				if (path === "/sign-out") {
					broadcastSessionUpdate("signout");
				} else if (path === "/update-user" || path === "/update-session") {
					broadcastSessionUpdate("updateUser");
				}
			},
		},
	];

	for (const plugin of plugins) {
		if (plugin.getAtoms) {
			Object.assign(pluginsAtoms, plugin.getAtoms?.($fetch));
		}
		if (plugin.pathMethods) {
			Object.assign(pluginPathMethods, plugin.pathMethods);
		}
		if (plugin.atomListeners) {
			atomListeners.push(...plugin.atomListeners);
		}
	}

	const $store = {
		notify: (
			signal?: (Omit<string, "$sessionSignal"> | "$sessionSignal") | undefined,
		) => {
			pluginsAtoms[signal as keyof typeof pluginsAtoms]!.set(
				!pluginsAtoms[signal as keyof typeof pluginsAtoms]!.get(),
			);
		},
		listen: (
			signal: Omit<string, "$sessionSignal"> | "$sessionSignal",
			listener: (value: boolean, oldValue?: boolean | undefined) => void,
		) => {
			pluginsAtoms[signal as keyof typeof pluginsAtoms]!.subscribe(listener);
		},
		atoms: pluginsAtoms,
	};

	for (const plugin of plugins) {
		if (plugin.getActions) {
			pluginsActions = defu(
				plugin.getActions?.($fetch, $store, options) ?? {},
				pluginsActions,
			);
		}
	}
	return {
		get baseURL() {
			return baseURL;
		},
		pluginsActions,
		pluginsAtoms,
		pluginPathMethods,
		atomListeners,
		hydrateSession,
		$sessionSignal,
		$fetch,
		$store,
	};
};
