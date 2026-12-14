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
import type { StoredCookie, StoredCookieMap } from "./cookies";
import {
	getCookie,
	getSetCookie,
	hasBetterAuthCookies,
	hasSessionCookieChanged,
	isAuthEndpointPath,
	parseStoredCookies,
	splitStoredCookies,
} from "./cookies";
import type { ExposedBridges } from "./preload";
import type { ElectronClientOptions, Storage } from "./types/client";
import {
	getChannelPrefixWithDelimiter,
	isProcessType,
	parseProtocolScheme,
} from "./utils";
import { PACKAGE_VERSION } from "./version";

const { app, webContents } = electron;

const createCookieJar = (
	storage: Storage,
	cookieName: string,
	legacyLocalCacheName: string,
) => {
	// Session-only cookies (`expires === null`, e.g. `rememberMe: false`) stay
	// strictly in process memory and are never written to disk.
	const sessionCookies = new Map<string, StoredCookie>();
	// Fallback store for persistent cookies only when OS encryption is unavailable.
	const volatilePersistentCookies = new Map<string, StoredCookie>();
	// Keys deleted or superseded by session-only cookies while encryption was unavailable.
	const evictedPersistentKeys = new Set<string>();
	let purgedLegacyCookies = false;

	const getSafeStorage = () => electron?.safeStorage;
	// Electron 46 removed the sync safeStorage API; use the async one when present.
	const getAsyncSafeStorage = () => {
		const safeStorage = getSafeStorage();
		return typeof safeStorage?.isAsyncEncryptionAvailable === "function" &&
			typeof safeStorage.encryptStringAsync === "function" &&
			typeof safeStorage.decryptStringAsync === "function"
			? safeStorage
			: undefined;
	};
	// Async mode: plaintext of the stored blob, decrypted once after app ready and updated on each write.
	let asyncState: "loading" | "ready" | "unavailable" = "loading";
	let asyncBlob: string | null = null;
	let asyncWrites = Promise.resolve();

	const isEncryptionAvailable = () =>
		getAsyncSafeStorage()
			? asyncState === "ready"
			: Boolean(getSafeStorage()?.isEncryptionAvailable?.());

	const queueAsyncWrite = (json: string) => {
		asyncBlob = json;
		asyncWrites = asyncWrites
			.then(async () => {
				const encrypted = await getAsyncSafeStorage()?.encryptStringAsync(json);
				if (encrypted) {
					storage.setItem(cookieName, base64.encode(encrypted));
				}
			})
			.catch(() => {});
	};

	const loadAsyncBlob = async () => {
		const safeStorage = getAsyncSafeStorage();
		if (!safeStorage) {
			return;
		}
		if (!(await safeStorage.isAsyncEncryptionAvailable().catch(() => false))) {
			asyncState = "unavailable";
			return;
		}
		for (;;) {
			const item = storage.getItem(cookieName);
			if (!item || typeof item !== "string") {
				break;
			}
			const decrypted = await safeStorage
				.decryptStringAsync(Buffer.from(base64.decode(item)))
				.catch(() => null);
			// Decrypt again if the blob changed (for example, it was cleared) while decrypting.
			if (storage.getItem(cookieName) !== item) {
				continue;
			}
			asyncBlob = decrypted?.result ?? null;
			if (decrypted?.shouldReEncrypt) {
				queueAsyncWrite(decrypted.result);
			}
			break;
		}
		asyncState = "ready";
	};

	const clearLegacyLocalCache = () => {
		try {
			if (storage.getItem(legacyLocalCacheName) !== null) {
				storage.setItem(legacyLocalCacheName, null);
			}
		} catch {
			// Ignore storage errors during best-effort legacy cleanup.
		}
	};

	const decryptStoredBlob = (): string | null => {
		if (getAsyncSafeStorage()) {
			return asyncState === "ready" ? asyncBlob : null;
		}
		const safeStorage = getSafeStorage();
		if (!safeStorage?.isEncryptionAvailable?.()) {
			return null;
		}
		const item = storage.getItem(cookieName);
		if (!item || typeof item !== "string") {
			return null;
		}
		try {
			return safeStorage.decryptString(Buffer.from(base64.decode(item)));
		} catch {
			return null;
		}
	};

	const encryptAndWritePersistent = (persistent: StoredCookieMap): boolean => {
		if (getAsyncSafeStorage()) {
			if (asyncState !== "ready") {
				return false;
			}
			queueAsyncWrite(JSON.stringify(persistent));
			return true;
		}
		const safeStorage = getSafeStorage();
		if (!safeStorage?.encryptString) {
			return false;
		}
		try {
			storage.setItem(
				cookieName,
				base64.encode(safeStorage.encryptString(JSON.stringify(persistent))),
			);
			return true;
		} catch {
			return false;
		}
	};

	const purgePersistedSessionCookies = () => {
		if (purgedLegacyCookies || !isEncryptionAvailable()) {
			return;
		}
		const item = storage.getItem(cookieName);
		if (!item || typeof item !== "string") {
			purgedLegacyCookies = true;
			return;
		}
		const decrypted = decryptStoredBlob();
		if (decrypted === null) {
			return;
		}
		purgedLegacyCookies = true;
		const parsed = parseStoredCookies(decrypted);
		let hasSessionOnly = false;
		for (const entry of Object.values(parsed)) {
			if (entry.expires === null) {
				hasSessionOnly = true;
				break;
			}
		}
		if (hasSessionOnly) {
			const { persistent } = splitStoredCookies(parsed);
			encryptAndWritePersistent(persistent);
		}
	};

	const migrateVolatilePersistentCookies = (): StoredCookieMap => {
		const diskPersistent = splitStoredCookies(
			parseStoredCookies(decryptStoredBlob()),
		).persistent;
		let diskChanged = false;
		for (const key of Object.keys(diskPersistent)) {
			if (sessionCookies.has(key) || evictedPersistentKeys.has(key)) {
				delete diskPersistent[key];
				diskChanged = true;
			}
		}
		if (volatilePersistentCookies.size === 0) {
			if (!diskChanged || encryptAndWritePersistent(diskPersistent)) {
				evictedPersistentKeys.clear();
			}
			return diskPersistent;
		}
		const volatilePersistent = splitStoredCookies(
			Object.fromEntries(volatilePersistentCookies),
		).persistent;
		const merged: StoredCookieMap = {
			...diskPersistent,
			...volatilePersistent,
		};
		if (
			(Object.keys(volatilePersistent).length === 0 && !diskChanged) ||
			encryptAndWritePersistent(merged)
		) {
			volatilePersistentCookies.clear();
			evictedPersistentKeys.clear();
		}
		return merged;
	};

	const readPersistedCookies = (): StoredCookieMap => {
		purgePersistedSessionCookies();
		if (isEncryptionAvailable()) {
			return migrateVolatilePersistentCookies();
		}
		return splitStoredCookies(Object.fromEntries(volatilePersistentCookies))
			.persistent;
	};

	const readJson = (): string => {
		const persisted = readPersistedCookies();
		const merged: StoredCookieMap = {
			...persisted,
			...Object.fromEntries(sessionCookies),
		};
		return JSON.stringify(merged);
	};

	const applySetCookieHeaders = (
		setCookieHeaders: string[],
		cookiePrefix: string | string[],
	): boolean => {
		const hasRelevantCookie = setCookieHeaders.some((header) =>
			hasBetterAuthCookies(header, cookiePrefix),
		);
		if (!hasRelevantCookie) {
			return false;
		}

		const prevPersisted = readPersistedCookies();
		const prevJson = JSON.stringify({
			...prevPersisted,
			...Object.fromEntries(sessionCookies),
		});

		let nextJson = prevJson;
		for (const header of setCookieHeaders) {
			nextJson = getSetCookie(header, nextJson);
		}

		const { persistent, session } = splitStoredCookies(
			parseStoredCookies(nextJson),
		);

		sessionCookies.clear();
		for (const [key, entry] of Object.entries(session)) {
			sessionCookies.set(key, entry);
		}

		if (isEncryptionAvailable()) {
			if (JSON.stringify(persistent) !== JSON.stringify(prevPersisted)) {
				encryptAndWritePersistent(persistent);
			}
		} else {
			for (const key of Object.keys(prevPersisted)) {
				if (!(key in persistent)) {
					evictedPersistentKeys.add(key);
				}
			}
			for (const key of Object.keys(session)) {
				evictedPersistentKeys.add(key);
			}
			volatilePersistentCookies.clear();
			for (const [key, entry] of Object.entries(persistent)) {
				evictedPersistentKeys.delete(key);
				volatilePersistentCookies.set(key, entry);
			}
		}

		return hasSessionCookieChanged(prevJson, readJson());
	};

	const clear = () => {
		sessionCookies.clear();
		volatilePersistentCookies.clear();
		evictedPersistentKeys.clear();
		if (storage.getItem(cookieName) !== null || asyncBlob !== null) {
			if (isEncryptionAvailable()) {
				encryptAndWritePersistent({});
			} else {
				try {
					storage.setItem(cookieName, null);
				} catch {
					// Ignore storage errors when clearing without encryption.
				}
			}
		}
		clearLegacyLocalCache();
	};

	let ready: Promise<void> = Promise.resolve();
	if (isProcessType("browser")) {
		clearLegacyLocalCache();
		const useAsync = Boolean(getAsyncSafeStorage());
		if (!useAsync) {
			purgePersistedSessionCookies();
		}
		if (useAsync || !purgedLegacyCookies) {
			const loaded = (app?.whenReady?.() ?? Promise.resolve())
				.then(async () => {
					if (useAsync) {
						await loadAsyncBlob();
					}
					purgePersistedSessionCookies();
					if (
						isEncryptionAvailable() &&
						(volatilePersistentCookies.size > 0 ||
							evictedPersistentKeys.size > 0 ||
							sessionCookies.size > 0)
					) {
						migrateVolatilePersistentCookies();
					}
				})
				.catch(() => {});
			// Requests wait for the stored cookie only when it is decrypted asynchronously.
			if (useAsync) {
				ready = loaded;
			}
		}
	}

	return {
		ready,
		readJson,
		applySetCookieHeaders,
		clear,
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
	const legacyLocalCacheName = `${opts.storagePrefix}.local_cache`;
	const cookieJar = createCookieJar(
		opts.storage,
		cookieName,
		legacyLocalCacheName,
	);
	const clearSessionCache = () => {
		cookieJar.clear();
		store?.atoms.session?.set({
			...store.atoms.session.get(),
			data: null,
			error: null,
			isPending: false,
		});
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
					await cookieJar.ready;
					const storedCookie = cookieJar.readJson();
					const cookie = getCookie(storedCookie);
					options ||= {};
					options.credentials = "omit";
					options.headers = {
						origin: `${scheme}:/`,
						...options.headers,
						cookie,
						"user-agent": app.userAgentFallback,
						"x-skip-oauth-proxy": "true",
					};

					if (isAuthEndpointPath(url, options.baseURL, "/sign-out")) {
						clearSessionCache();
					}

					return {
						url,
						options,
					};
				},
				hooks: {
					onSuccess: async (context) => {
						const setCookies =
							typeof context.response.headers.getSetCookie === "function"
								? context.response.headers.getSetCookie()
								: [context.response.headers.get("set-cookie")].filter(
										(header): header is string => Boolean(header),
									);

						if (
							setCookies.length > 0 &&
							cookieJar.applySetCookieHeaders(setCookies, opts.cookiePrefix)
						) {
							store?.notify("$sessionSignal");
						}

						if (
							isAuthEndpointPath(
								context.request.url,
								context.request.baseURL,
								"/sign-out",
							)
						) {
							clearSessionCache();
						}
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
				return getCookie(cookieJar.readJson());
			};

			return {
				/**
				 * Gets the stored cookie.
				 *
				 * You can use this to get the cookie stored in
				 * the device and use it in your fetch requests.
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
