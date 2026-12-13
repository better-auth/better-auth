import { Buffer } from "node:buffer";
import { isDevelopment, isTest } from "@better-auth/core/env";
import { base64 } from "@better-auth/utils/base64";
import type { BetterFetch } from "@better-fetch/fetch";
import type { BetterAuthClientPlugin, ClientStore } from "better-auth";
import electron from "electron";
import type {
	ElectronAuthenticateOptions,
	ElectronRequestAuthOptions,
} from "./authenticate";
import { authenticate, requestAuth } from "./authenticate";
import { setupMain, withGetWindowFallback } from "./browser";
import {
	getCookie,
	getSetCookie,
	hasBetterAuthCookies,
	hasSessionCookieChanged,
} from "./cookies";
import type { ExposedBridges } from "./preload";
import type { ElectronClientOptions, Storage } from "./types/client";
import {
	getChannelPrefixWithDelimiter,
	isProcessType,
	parseProtocolScheme,
} from "./utils";
import { PACKAGE_VERSION } from "./version";

const { app, safeStorage, webContents } = electron;

const hasAsyncSafeStorage = () =>
	typeof safeStorage?.isAsyncEncryptionAvailable === "function" &&
	typeof safeStorage.encryptStringAsync === "function" &&
	typeof safeStorage.decryptStringAsync === "function";

/**
 * Electron 46 removed the sync `safeStorage` methods. Reads have to stay sync
 * (`getCookie()`), so the stored values are decrypted once after the app is
 * ready and served from memory.
 */
const asyncStorageAdapter = (storage: Storage, sessionKeys: Set<string>) => {
	const memory = new Map<string, string>();
	let canEncrypt = false;

	const persist = async (name: string, value: string) => {
		if (!canEncrypt) return;
		const encrypted = await safeStorage.encryptStringAsync(value);
		storage.setItem(name, base64.encode(encrypted));
	};

	const load = async (name: string) => {
		const item = storage.getItem(name);
		if (!item || typeof item !== "string") return;
		const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(
			Buffer.from(base64.decode(item)),
		);
		memory.set(name, result);
		if (shouldReEncrypt) await persist(name, result);
	};

	const loadAll = async () => {
		await app.whenReady();
		canEncrypt = await safeStorage.isAsyncEncryptionAvailable();
		if (!canEncrypt) return;
		// An unreadable value counts as missing, and the next write replaces it.
		await Promise.allSettled([...sessionKeys].map(load));
	};

	// Requests wait for the initial load, and writes run in order after it, so the
	// last write is the one on disk.
	let queue = loadAll().catch(() => {});

	return {
		getDecrypted: (name: string) => memory.get(name) ?? null,
		setEncrypted: (name: string, value: string) => {
			memory.set(name, value);
			queue = queue.then(() => persist(name, value)).catch(() => {});
		},
		settled: () => queue,
	};
};

const storageAdapter = (storage: Storage, sessionKeys: Set<string>) => {
	if (hasAsyncSafeStorage()) {
		return asyncStorageAdapter(storage, sessionKeys);
	}

	const memory = new Map<string, string>();

	return {
		...storage,
		getDecrypted: (name: string) => {
			if (sessionKeys.has(name) && memory.has(name)) {
				return memory.get(name) ?? null;
			}

			if (!safeStorage.isEncryptionAvailable()) return null;
			const item = storage.getItem(name);
			if (!item || typeof item !== "string") return null;
			try {
				return safeStorage.decryptString(Buffer.from(base64.decode(item)));
			} catch {
				return null;
			}
		},
		setEncrypted: (name: string, value: string) => {
			if (!safeStorage.isEncryptionAvailable()) {
				if (sessionKeys.has(name)) {
					memory.set(name, value);
				}
				return;
			}
			try {
				storage.setItem(name, base64.encode(safeStorage.encryptString(value)));
			} catch {
				return;
			}
		},
		settled: () => Promise.resolve(),
	};
};

export const electronClient = <O extends ElectronClientOptions>(options: O) => {
	const opts = {
		storagePrefix: "better-auth",
		cookiePrefix: "better-auth",
		channelPrefix: "better-auth",
		callbackPath: "/auth/callback",
		...options,
	};

	const { scheme } = parseProtocolScheme(opts.protocol);

	let store: ClientStore | null = null;
	const cookieName = `${opts.storagePrefix}.cookie`;
	const localCacheName = `${opts.storagePrefix}.local_cache`;
	const { getDecrypted, setEncrypted, settled } = storageAdapter(
		opts.storage,
		new Set([cookieName, localCacheName]),
	);
	const clearSessionCache = () => {
		setEncrypted(cookieName, "{}");
		store?.atoms.session?.set({
			...store.atoms.session.get(),
			data: null,
			error: null,
			isPending: false,
		});
		setEncrypted(localCacheName, "{}");
	};

	if (
		(isDevelopment() || isTest()) &&
		// At least 1 dot, no leading or trailing dot, no consecutive dots
		/^(?!\.)(?!.*\.\.)(?!.*\.$)[^.]+\.[^.]+$/.test(scheme)
	) {
		console.warn(
			"The provided scheme does not follow the reverse domain name notation. For example: `app.example.com` -> `com.example.app`.",
		);
	}

	return {
		id: "electron",
		version: PACKAGE_VERSION,
		fetchPlugins: [
			{
				id: "electron",
				name: "Electron",
				async init(url, options) {
					if (!isProcessType("browser")) {
						throw new Error(
							"Requests must be made from the Electron main process",
						);
					}
					await settled();
					const storedCookie = getDecrypted(cookieName);
					const cookie = getCookie(storedCookie || "{}");
					options ||= {};
					options.credentials = "omit";
					options.headers = {
						origin: `${scheme}:/`,
						...options.headers,
						cookie,
						"user-agent": app.userAgentFallback,
						"x-skip-oauth-proxy": "true",
					};

					if (url.endsWith("/sign-out")) {
						clearSessionCache();
					}

					return {
						url,
						options,
					};
				},
				hooks: {
					onSuccess: async (context) => {
						const setCookie = context.response.headers.get("set-cookie");

						if (setCookie) {
							if (hasBetterAuthCookies(setCookie, opts.cookiePrefix)) {
								const prevCookie = getDecrypted(cookieName);
								const toSetCookie = getSetCookie(
									setCookie || "{}",
									prevCookie ?? undefined,
								);

								if (hasSessionCookieChanged(prevCookie, toSetCookie)) {
									setEncrypted(cookieName, toSetCookie);
									store?.notify("$sessionSignal");
								} else {
									setEncrypted(cookieName, toSetCookie);
								}
							}
						}

						if (
							context.request.url.toString().includes("/get-session") &&
							!opts.disableCache
						) {
							const data = context.data;
							setEncrypted(localCacheName, JSON.stringify(data));
						}
						if (context.request.url.toString().includes("/sign-out")) {
							clearSessionCache();
						}
						// The app may quit as soon as the request resolves.
						await settled();
					},
					onError: async (context) => {
						webContents
							.getFocusedWebContents()
							?.send(
								`${getChannelPrefixWithDelimiter(opts.channelPrefix)}error`,
								{
									...context.error,
									path: context.request.url,
								},
							);
					},
				},
			},
		],
		getActions: ($fetch: BetterFetch, $store, clientOptions) => {
			store = $store;
			let getWindow: () => electron.BrowserWindow | null | undefined = () =>
				null;

			const getCookieFn = () => {
				const cookie = getDecrypted(cookieName);
				return getCookie(cookie || "{}");
			};

			return {
				/**
				 * Gets the stored cookie.
				 *
				 * You can use this to get the cookie stored in
				 * the device and use it in your fetch requests.
				 *
				 * On Electron versions with the async `safeStorage` API, this
				 * returns an empty string until the stored cookie is decrypted
				 * after `app.whenReady()`. Await a request such as
				 * `client.getSession()` first if you call it during startup.
				 *
				 * @example
				 * ```ts
				 * const cookie = client.getCookie();
				 * await fetch("https://api.example.com", {
				 *   headers: {
				 *    cookie,
				 *   },
				 * });
				 * ```
				 */
				getCookie: getCookieFn,
				/**
				 * Exchanges the authorization code for a session.
				 *
				 * Use this when you need to manually complete the exchange
				 * (e.g., when another app registered the scheme or deep linking fails).
				 *
				 * The authorization code is returned when the user is authorized in the browser. (`electron_authorization_code`)
				 *
				 * Note: Must be called after `requestAuth`, since the code verifier and state are stored when the auth flow is initiated.
				 */
				authenticate: async (data: ElectronAuthenticateOptions) => {
					return await authenticate({
						...data,
						$fetch,
						options,
						getWindow: withGetWindowFallback(getWindow),
					});
				},
				/**
				 * Initiates the authentication process.
				 * Opens the system's default browser for user authentication.
				 */
				requestAuth: (options?: ElectronRequestAuthOptions | undefined) =>
					requestAuth(clientOptions, opts, options),
				/**
				 * Sets up the main process.
				 *
				 * - Registers custom protocol scheme.
				 * - Registers IPC bridge handlers.
				 * - Handles content security policy if needed.
				 */
				setupMain: (cfg?: {
					csp?: boolean | undefined;
					bridges?: boolean | undefined;
					scheme?: boolean | undefined;
					getWindow?: () => electron.BrowserWindow | null | undefined;
				}) => {
					if (cfg?.getWindow) {
						getWindow = cfg.getWindow;
					}
					return setupMain(
						$fetch,
						store,
						getCookieFn,
						opts,
						clientOptions,
						cfg,
					);
				},
				$Infer: {} as {
					Bridges: ExposedBridges<O>;
				},
			};
		},
	} satisfies BetterAuthClientPlugin;
};

export { handleDeepLink } from "./browser";
export type * from "./types/client";
export { normalizeUserOutput } from "./user";
