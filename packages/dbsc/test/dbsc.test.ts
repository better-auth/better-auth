import type { BetterAuthPlugin } from "@better-auth/core";
import { createAuthEndpoint } from "@better-auth/core/api";
import type { SecondaryStorage } from "@better-auth/core/db";
import type { BetterAuthOptions } from "better-auth";
import { parseSetCookieHeader, setSessionCookie } from "better-auth/cookies";
import { admin, bearer, multiSession, twoFactor } from "better-auth/plugins";
import { getTestInstance } from "better-auth/test";
import type { CryptoKey, JWK } from "jose";
import { CompactSign, exportJWK, generateKeyPair } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dbsc } from "../src";

const BASE = "http://localhost:3000/api/auth";
const ORIGIN = "http://localhost:3000";
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

type Algorithm = "ES256" | "RS256";

/** A browser cookie jar plus a device key, standing in for Chrome. */
async function createBrowser(alg: Algorithm = "ES256") {
	const { privateKey, publicKey } = await generateKeyPair(alg, {
		extractable: true,
	});
	const jar = new Map<string, string>();
	const browser = {
		jar,
		privateKey,
		publicJwk: await exportJWK(publicKey),
		cookieHeader: () =>
			[...jar].map(([name, value]) => `${name}=${value}`).join("; "),
		store(response: Response) {
			for (const [name, { value, "max-age": maxAge }] of parseSetCookieHeader(
				response.headers.get("set-cookie") ?? "",
			)) {
				if (value === "" || maxAge === 0) jar.delete(name);
				else jar.set(name, value);
			}
		},
		/** Signs with this device's key unless `key` overrides it. */
		sign(jti: unknown, key: { privateKey?: CryptoKey; jwk?: JWK } = {}) {
			return new CompactSign(new TextEncoder().encode(JSON.stringify({ jti })))
				.setProtectedHeader({
					alg,
					typ: "dbsc+jwt",
					...(key.jwk ? { jwk: key.jwk } : {}),
				})
				.sign(key.privateKey ?? privateKey);
		},
	};
	return browser;
}

type Browser = Awaited<ReturnType<typeof createBrowser>>;

function readRegistrationChallenge(response: Response) {
	const header = response.headers.get("secure-session-registration");
	return header ? (/challenge="([^"]+)"/.exec(header)?.[1] ?? null) : null;
}

function readRefreshChallenge(response: Response) {
	const header = response.headers.get("secure-session-challenge");
	return header ? (/^"([^"]+)"/.exec(header)?.[1] ?? null) : null;
}

function boundCookieName(jar: Map<string, string>) {
	return [...jar.keys()].find(
		(name) => name.includes(".dbsc_") && !name.endsWith("dbsc_registration"),
	);
}

/** The browser's cookies without its bound cookie, as a copied cookie jar. */
function withoutBoundCookie(browser: Browser) {
	const copied = new Map(browser.jar);
	copied.delete(boundCookieName(browser.jar)!);
	return [...copied].map(([name, value]) => `${name}=${value}`).join("; ");
}

/** The session token inside the browser's signed session cookie. */
function sessionToken(browser: Browser) {
	const cookie = browser.jar.get("better-auth.session_token")!;
	return decodeURIComponent(cookie).split(".")[0]!;
}

/** A secondary storage that, like a real one, drops entries once their TTL passes. */
function createMemoryStorage() {
	const entries = new Map<string, { value: string; expiresAt: number }>();
	const get = (key: string) => {
		const entry = entries.get(key);
		if (!entry) return null;
		if (entry.expiresAt <= Date.now()) {
			entries.delete(key);
			return null;
		}
		return entry.value;
	};
	const storage: SecondaryStorage = {
		get,
		set: (key, value, ttl) => {
			entries.set(key, {
				value,
				expiresAt: ttl ? Date.now() + ttl * 1000 : Number.POSITIVE_INFINITY,
			});
		},
		getAndDelete: (key) => {
			const value = get(key);
			entries.delete(key);
			return value;
		},
		increment: (key, ttl) => {
			const count = Number(get(key) ?? 0) + 1;
			entries.set(key, {
				value: String(count),
				expiresAt: Date.now() + ttl * 1000,
			});
			return count;
		},
		delete: (key) => {
			entries.delete(key);
		},
	};
	return { get, storage };
}

/** Signs the user in from a navigation and answers with a redirect. */
function redirectingSignIn(email: string) {
	const signIn = async (ctx: Parameters<typeof setSessionCookie>[0]) => {
		const found = await ctx.context.internalAdapter.findUserByEmail(email);
		const session = await ctx.context.internalAdapter.createSession(
			found!.user.id,
		);
		await setSessionCookie(ctx, { session, user: found!.user });
	};
	return {
		id: "redirecting-sign-in",
		endpoints: {
			signInWithThrownRedirect: createAuthEndpoint(
				"/test/thrown-redirect",
				{ method: "GET" },
				async (ctx) => {
					await signIn(ctx);
					throw ctx.redirect("/dashboard");
				},
			),
			signInWithRedirectResponse: createAuthEndpoint(
				"/test/redirect-response",
				{ method: "GET" },
				async (ctx) => {
					await signIn(ctx);
					return new Response(null, {
						status: 303,
						headers: { location: "/dashboard" },
					});
				},
			),
		},
	} satisfies BetterAuthPlugin;
}

type SendOptions = {
	method?: string;
	headers?: Record<string, string>;
	body?: unknown;
	/** `null` leaves the Origin header out. */
	origin?: string | null;
	/** Replaces the browser's own cookies. */
	cookie?: string;
};

async function setup(overrides: Partial<BetterAuthOptions> = {}) {
	const instance = await getTestInstance({
		plugins: [dbsc()],
		...overrides,
	});
	const { auth, testUser } = instance;

	async function send(browser: Browser, path: string, init: SendOptions = {}) {
		const headers: Record<string, string> = {
			"sec-fetch-site": "same-origin",
			...(init.body ? { "content-type": "application/json" } : {}),
			...init.headers,
		};
		if (init.origin !== null) headers.origin = init.origin ?? ORIGIN;
		const cookie = init.cookie ?? browser.cookieHeader();
		if (cookie) headers.cookie = cookie;
		const response = await auth.handler(
			new Request(`${BASE}${path}`, {
				method: init.method ?? "GET",
				headers,
				body: init.body ? JSON.stringify(init.body) : undefined,
			}),
		);
		browser.store(response);
		return response;
	}

	async function signIn(browser: Browser, headers?: Record<string, string>) {
		return send(browser, "/sign-in/email", {
			method: "POST",
			body: { email: testUser.email, password: testUser.password },
			headers,
		});
	}

	/** Chrome's registration request: a POST with no body. */
	async function register(
		browser: Browser,
		challenge: string,
		init: SendOptions = {},
	) {
		return send(browser, "/dbsc/register", {
			...init,
			method: "POST",
			headers: {
				"secure-session-response": await browser.sign(challenge, {
					jwk: browser.publicJwk,
				}),
			},
		});
	}

	async function refresh(
		browser: Browser,
		sessionIdentifier: string,
		proof?: string,
		init: SendOptions = {},
	) {
		return send(browser, "/dbsc/refresh", {
			...init,
			method: "POST",
			headers: {
				"sec-secure-session-id": sessionIdentifier,
				...(proof ? { "secure-session-response": proof } : {}),
			},
		});
	}

	/** A refresh that first asks for a challenge, as Chrome does without one. */
	async function renew(browser: Browser, sessionIdentifier: string) {
		const challenge = readRefreshChallenge(
			await refresh(browser, sessionIdentifier),
		)!;
		return refresh(browser, sessionIdentifier, await browser.sign(challenge));
	}

	async function getSession(browser: Browser, init: SendOptions = {}) {
		const response = await send(browser, "/get-session", init);
		return response.json();
	}

	async function signInAndBind(alg: Algorithm = "ES256") {
		const browser = await createBrowser(alg);
		const signInResponse = await signIn(browser);
		const challenge = readRegistrationChallenge(signInResponse)!;
		const registration = await register(browser, challenge);
		expect(registration.status).toBe(200);
		const instructions = await registration.json();
		return {
			nextChallenge: readRefreshChallenge(registration),
			browser,
			instructions,
			sessionIdentifier: instructions.session_identifier as string,
		};
	}

	/** The stored session, read without any plugin check. */
	async function storedSession(browser: Browser) {
		const { internalAdapter } = await auth.$context;
		const found = await internalAdapter.findSession(sessionToken(browser));
		return found!.session;
	}

	async function bindingOf(sessionId: string) {
		const { internalAdapter } = await auth.$context;
		return internalAdapter.findVerificationValue(`dbsc-binding:${sessionId}`);
	}

	return {
		...instance,
		send,
		signIn,
		register,
		refresh,
		renew,
		getSession,
		signInAndBind,
		storedSession,
		bindingOf,
	};
}

afterEach(() => {
	vi.useRealTimers();
});

describe("dbsc", () => {
	it("offers registration on a same-origin sign-in response", async () => {
		const { signIn } = await setup();
		const response = await signIn(await createBrowser());

		const header = response.headers.get("secure-session-registration");
		expect(header).toMatch(
			/^\(ES256 RS256\);path="\/api\/auth\/dbsc\/register";challenge="[^"]+"$/,
		);
	});

	it.each(["ES256", "RS256"] as const)(
		"registers a %s device key and returns session instructions",
		async (alg) => {
			const { signInAndBind, getSession, bindingOf } = await setup();
			const { browser, instructions } = await signInAndBind(alg);

			const name = boundCookieName(browser.jar)!;
			expect(name).toMatch(/^better-auth\.dbsc_/);
			expect(instructions).toMatchObject({
				refresh_url: "/api/auth/dbsc/refresh",
				scope: { include_site: false },
				credentials: [
					{
						type: "cookie",
						name,
						attributes: "Path=/; HttpOnly; SameSite=Lax",
					},
				],
				allowed_refresh_initiators: [],
			});

			const { session } = await getSession(browser);
			expect(instructions.session_identifier).toBe(session.id);
			expect(session.deviceBinding).toBe("bound");
			const binding = await bindingOf(session.id);
			expect(JSON.parse(binding!.value).publicKey).toMatchObject({
				kty: browser.publicJwk.kty,
			});
		},
	);

	it("accepts the session only together with its bound cookie", async () => {
		const { signInAndBind, getSession, auth } = await setup();
		const { browser } = await signInAndBind();
		expect(await getSession(browser)).not.toBeNull();

		const headers = new Headers({ cookie: withoutBoundCookie(browser) });
		expect(await auth.api.getSession({ headers })).toBeNull();
		await expect(auth.api.listSessions({ headers })).rejects.toMatchObject({
			statusCode: 401,
		});
	});

	it("rejects a copied session token on its own", async () => {
		const { signInAndBind, auth } = await setup();
		const { browser } = await signInAndBind();
		const session = await auth.api.getSession({
			headers: new Headers({ cookie: browser.cookieHeader() }),
		});

		const replay = await auth.handler(
			new Request(`${BASE}/get-session`, {
				headers: {
					cookie: `better-auth.session_token=${browser.jar.get("better-auth.session_token")}`,
				},
			}),
		);
		expect(await replay.json()).toBeNull();
		expect(session).not.toBeNull();
	});

	it("still enforces the binding when the cookie cache is on", async () => {
		const { signInAndBind, auth } = await setup({
			session: { cookieCache: { enabled: true, maxAge: 300 } },
		});
		const { browser } = await signInAndBind();
		expect(browser.jar.has("better-auth.session_data")).toBe(true);

		expect(
			await auth.api.getSession({
				headers: new Headers({ cookie: withoutBoundCookie(browser) }),
			}),
		).toBeNull();
	});

	it("refuses a cookie-cache copy taken before the key was registered", async () => {
		const { signIn, register, auth } = await setup({
			session: { cookieCache: { enabled: true, maxAge: 300 } },
		});
		const browser = await createBrowser();
		const challenge = readRegistrationChallenge(await signIn(browser))!;
		expect(browser.jar.has("better-auth.session_data")).toBe(true);
		const cookie = browser.cookieHeader();
		expect(
			await auth.api.getSession({ headers: new Headers({ cookie }) }),
		).not.toBeNull();

		expect((await register(browser, challenge)).status).toBe(200);
		expect(
			await auth.api.getSession({ headers: new Headers({ cookie }) }),
		).toBeNull();
	});

	it("refuses a pre-registration cookie-cache copy that lives longer than cookieCache.maxAge", async () => {
		const { signIn, register, auth } = await setup({
			session: { cookieCache: { enabled: true, maxAge: 300 } },
			advanced: {
				cookies: { session_data: { attributes: { maxAge: 3600 } } },
			},
		});
		const browser = await createBrowser();
		const challenge = readRegistrationChallenge(await signIn(browser))!;
		const cookie = browser.cookieHeader();
		expect((await register(browser, challenge)).status).toBe(200);

		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 20 * MINUTE);
		expect(
			await auth.api.getSession({ headers: new Headers({ cookie }) }),
		).toBeNull();
	});

	it("accepts a pre-registration cookie-cache copy that comes with the bound cookie", async () => {
		const { signIn, register, send } = await setup({
			session: { cookieCache: { enabled: true, maxAge: 300 } },
		});
		const browser = await createBrowser();
		const challenge = readRegistrationChallenge(await signIn(browser))!;
		const staleCache = browser.jar.get("better-auth.session_data")!;
		expect((await register(browser, challenge)).status).toBe(200);
		browser.jar.set("better-auth.session_data", staleCache);

		const update = await send(browser, "/update-user", {
			method: "POST",
			body: { name: "Renamed" },
		});
		expect(update.status).toBe(200);
	});

	it("keeps serving an unbound session from the cookie cache", async () => {
		const { signIn, getSession } = await setup({
			session: { cookieCache: { enabled: true, maxAge: 300 } },
		});
		const browser = await createBrowser();
		await signIn(browser);
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 11 * MINUTE);
		await getSession(browser);
		// The copy from that lookup still reads "pending"; this one replaces it.
		await getSession(browser);
		const cached = browser.jar.get("better-auth.session_data");
		expect(cached).toBeDefined();
		expect(await getSession(browser)).not.toBeNull();
		expect(browser.jar.get("better-auth.session_data")).toBe(cached);
	});

	it("replaces a cached copy that still reads pending once the session is recorded as unbound", async () => {
		const { signIn, getSession, storedSession, auth } = await setup({
			session: { cookieCache: { enabled: true, maxAge: 600 } },
		});
		const browser = await createBrowser();
		await signIn(browser);
		const { id } = await storedSession(browser);
		const { internalAdapter } = await auth.$context;
		const lookup = vi.spyOn(internalAdapter, "findVerificationValue");
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 6 * MINUTE + 1000);

		expect(await getSession(browser)).not.toBeNull();
		expect((await storedSession(browser)).deviceBinding).toBe("none");
		expect(lookup).toHaveBeenCalledWith(`dbsc-binding:${id}`);

		lookup.mockClear();
		expect(await getSession(browser)).not.toBeNull();
		expect(lookup).not.toHaveBeenCalledWith(`dbsc-binding:${id}`);
	});

	it("replaces only the cached copy of the request's own session", async () => {
		const { signIn, send } = await setup({
			plugins: [dbsc(), multiSession()],
			session: { cookieCache: { enabled: true, maxAge: 600 } },
		});
		const browser = await createBrowser();
		await signIn(browser);
		await send(browser, "/sign-up/email", {
			method: "POST",
			body: { email: "second@test.com", password: "password", name: "Second" },
		});
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 6 * MINUTE + 1000);

		const response = await send(browser, "/multi-session/list-device-sessions");
		expect(await response.json()).toHaveLength(2);
		const cachedCopies = response.headers
			.getSetCookie()
			.filter((cookie) => cookie.startsWith("better-auth.session_data="));
		expect(cachedCopies).toHaveLength(1);
	});

	describe("binding state on the session", () => {
		it("still requires the bound cookie when a write resets the state to pending", async () => {
			const { signInAndBind, getSession, storedSession, auth } = await setup();
			const { browser } = await signInAndBind();
			const session = await storedSession(browser);
			const { internalAdapter } = await auth.$context;
			await internalAdapter.updateSession(session.token, {
				deviceBinding: "pending",
			});

			expect(
				await auth.api.getSession({
					headers: new Headers({ cookie: withoutBoundCookie(browser) }),
				}),
			).toBeNull();
			expect(await getSession(browser)).not.toBeNull();
		});

		it("refuses a registration that cannot mark the session as bound", async () => {
			const { signIn, register, getSession, storedSession, bindingOf } =
				await setup({
					databaseHooks: { session: { update: { before: async () => false } } },
				});
			const browser = await createBrowser();
			const challenge = readRegistrationChallenge(await signIn(browser))!;
			const { id } = await storedSession(browser);

			const response = await register(browser, challenge);
			expect(response.status).toBe(400);
			expect(await bindingOf(id)).toBeNull();
			expect(boundCookieName(browser.jar)).toBeUndefined();
			expect((await storedSession(browser)).deviceBinding).toBe("pending");
			expect(await getSession(browser)).not.toBeNull();
		});

		it("marks a session as unbound only after registration closes, then stops looking", async () => {
			const { signIn, getSession, storedSession, auth } = await setup();
			const browser = await createBrowser();
			await signIn(browser);
			const { id } = await storedSession(browser);
			const { internalAdapter } = await auth.$context;
			const lookup = vi.spyOn(internalAdapter, "findVerificationValue");
			vi.useFakeTimers({ toFake: ["Date"] });
			const signedInAt = Date.now();

			// Past the 5-minute window, but a registration may still be saving.
			vi.setSystemTime(signedInAt + 5 * MINUTE + 30 * 1000);
			expect(await getSession(browser)).not.toBeNull();
			expect(lookup).toHaveBeenCalledWith(`dbsc-binding:${id}`);
			expect((await storedSession(browser)).deviceBinding).toBe("pending");

			vi.setSystemTime(signedInAt + 6 * MINUTE + 1000);
			expect(await getSession(browser)).not.toBeNull();
			expect((await storedSession(browser)).deviceBinding).toBe("none");

			lookup.mockClear();
			expect(await getSession(browser)).not.toBeNull();
			expect(lookup).not.toHaveBeenCalledWith(`dbsc-binding:${id}`);
		});

		it("restores the bound state when a registration finishes while the session is marked as unbound", async () => {
			const { signIn, getSession, storedSession, auth } = await setup();
			const browser = await createBrowser();
			await signIn(browser);
			const { id } = await storedSession(browser);
			const { internalAdapter } = await auth.$context;
			const updateSession = internalAdapter.updateSession;
			vi.spyOn(internalAdapter, "updateSession").mockImplementation(
				async (token, data) => {
					if (data.deviceBinding === "none") {
						// A late registration saves its binding and marks the session
						// as bound after the binding lookup, but before this write.
						await internalAdapter.createVerificationValue({
							identifier: `dbsc-binding:${id}`,
							value: "{}",
							expiresAt: new Date(Date.now() + DAY),
						});
						await updateSession(token, { deviceBinding: "bound" });
					}
					return updateSession(token, data);
				},
			);
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(Date.now() + 6 * MINUTE + 1000);

			expect(await getSession(browser)).toBeNull();
			expect((await storedSession(browser)).deviceBinding).toBe("bound");
		});

		it("leaves GET requests read-only with deferSessionRefresh", async () => {
			const { signIn, getSession, storedSession } = await setup({
				session: { deferSessionRefresh: true },
			});
			const browser = await createBrowser();
			await signIn(browser);
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(Date.now() + 6 * MINUTE + 1000);

			expect(await getSession(browser)).not.toBeNull();
			expect((await storedSession(browser)).deviceBinding).toBe("pending");
			expect(await getSession(browser, { method: "POST" })).not.toBeNull();
			expect((await storedSession(browser)).deviceBinding).toBe("none");
		});

		it("never binds a session created by impersonation", async () => {
			const { signIn, send, auth, testUser } = await setup({
				plugins: [dbsc(), admin()],
			});
			const { internalAdapter } = await auth.$context;
			const adminUser = (await internalAdapter.findUserByEmail(testUser.email))!
				.user;
			await internalAdapter.updateUser(adminUser.id, { role: "admin" });
			const target = await auth.api.signUpEmail({
				body: {
					email: "target@test.com",
					password: "target-password",
					name: "Target",
				},
			});
			const browser = await createBrowser();
			await signIn(browser);

			const response = await send(browser, "/admin/impersonate-user", {
				method: "POST",
				body: { userId: target.user.id },
			});
			expect(response.status).toBe(200);
			expect(readRegistrationChallenge(response)).toBeNull();
			const { session } = await response.json();
			expect(session.impersonatedBy).toBe(adminUser.id);
			expect(session.deviceBinding).toBe("none");
		});
	});

	it("refuses registration once the registration window has passed", async () => {
		const { signIn, register, storedSession, auth } = await setup();
		const browser = await createBrowser();
		await signIn(browser);
		const { id } = await storedSession(browser);
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 5 * MINUTE + 1000);
		// A challenge that is still valid, so only the session's age can refuse it.
		const challenge = "late-registration-challenge";
		await (await auth.$context).internalAdapter.createVerificationValue({
			identifier: `dbsc-registration:${challenge}`,
			value: id,
			expiresAt: new Date(Date.now() + MINUTE),
		});
		expect((await register(browser, challenge)).status).toBe(400);
	});

	it("removes a binding that a registration saves after registration closes", async () => {
		let saveDelayMs = 0;
		const { signIn, register, storedSession, bindingOf, getSession } =
			await setup({
				databaseHooks: {
					verification: {
						create: {
							before: async (verification) => {
								if (verification.identifier.startsWith("dbsc-binding:")) {
									vi.setSystemTime(Date.now() + saveDelayMs);
								}
								return undefined;
							},
						},
					},
				},
			});
		const browser = await createBrowser();
		const challenge = readRegistrationChallenge(await signIn(browser))!;
		const { id } = await storedSession(browser);
		vi.useFakeTimers({ toFake: ["Date"] });
		// The window check passes, but saving ends after the window and margin.
		vi.setSystemTime(Date.now() + 5 * MINUTE - 1000);
		saveDelayMs = 2 * MINUTE;

		expect((await register(browser, challenge)).status).toBe(400);
		expect(await bindingOf(id)).toBeNull();
		expect((await storedSession(browser)).deviceBinding).toBe("pending");
		expect(await getSession(browser)).not.toBeNull();
	});

	describe("registering a session", () => {
		it("requires the session cookie of the browser that registers", async () => {
			const { signIn, register, bindingOf, storedSession } = await setup();
			const browser = await createBrowser();
			const challenge = readRegistrationChallenge(await signIn(browser))!;

			expect((await register(browser, challenge, { cookie: "" })).status).toBe(
				400,
			);
			expect((await register(browser, challenge)).status).toBe(200);
			expect(await bindingOf((await storedSession(browser)).id)).not.toBeNull();
		});

		it("refuses to bind another session than the one it was offered for", async () => {
			const { signIn, register, bindingOf, storedSession, auth } =
				await setup();
			const browser = await createBrowser();
			const challenge = readRegistrationChallenge(await signIn(browser))!;
			const other = await createBrowser();
			await signIn(other);

			const response = await register(browser, challenge, {
				cookie: other.cookieHeader(),
			});
			expect(response.status).toBe(400);
			// The offer is used up, so the proof passed and the session check refused it.
			const { internalAdapter } = await auth.$context;
			expect(
				await internalAdapter.findVerificationValue(
					`dbsc-registration:${challenge}`,
				),
			).toBeNull();
			expect(await bindingOf((await storedSession(other)).id)).toBeNull();
			expect(await bindingOf((await storedSession(browser)).id)).toBeNull();
		});

		it("keeps the session token out of the verification store", async () => {
			const { signInAndBind, auth } = await setup();
			const { browser } = await signInAndBind();
			const token = sessionToken(browser);

			const { adapter } = await auth.$context;
			const rows = await adapter.findMany<{
				identifier: string;
				value: string;
			}>({ model: "verification" });
			expect(
				rows.some((row) => row.identifier.startsWith("dbsc-binding:")),
			).toBe(true);
			for (const row of rows) {
				expect(row.identifier).not.toContain(token);
				expect(row.value).not.toContain(token);
			}
		});
	});

	it("renews the bound cookie with the challenge sent ahead of time", async () => {
		const { signInAndBind, refresh, getSession } = await setup();
		const { browser, sessionIdentifier, nextChallenge } = await signInAndBind();
		expect(nextChallenge).toEqual(expect.any(String));
		const name = boundCookieName(browser.jar)!;
		const previous = browser.jar.get(name);

		const response = await refresh(
			browser,
			sessionIdentifier,
			await browser.sign(nextChallenge!),
		);
		expect(response.status).toBe(200);
		expect(readRefreshChallenge(response)).not.toBe(nextChallenge);
		expect(browser.jar.get(name)).not.toBe(previous);
		expect(await getSession(browser)).not.toBeNull();
	});

	it("renews the bound cookie after the browser signs a new challenge", async () => {
		const { signInAndBind, refresh, getSession } = await setup();
		const { browser, sessionIdentifier } = await signInAndBind();
		const name = boundCookieName(browser.jar)!;
		const previous = browser.jar.get(name);

		const unsigned = await refresh(browser, sessionIdentifier);
		expect(unsigned.status).toBe(403);
		expect(unsigned.headers.get("secure-session-challenge")).toContain(
			`;id="${sessionIdentifier}"`,
		);
		const challenge = readRefreshChallenge(unsigned)!;

		const signed = await refresh(
			browser,
			sessionIdentifier,
			await browser.sign(challenge),
		);
		expect(signed.status).toBe(200);
		expect((await signed.json()).session_identifier).toBe(sessionIdentifier);
		expect(browser.jar.get(name)).not.toBe(previous);
		expect(await getSession(browser)).not.toBeNull();

		// A tab that still sends the previous cookie keeps working until it expires.
		browser.jar.set(name, previous!);
		expect(await getSession(browser)).not.toBeNull();
	});

	it("keeps the challenge sent ahead short-lived when the bound cookie lives longer", async () => {
		const { signInAndBind, refresh, renew } = await setup({
			plugins: [dbsc({ boundCookieMaxAge: 3600 })],
		});
		const { browser, sessionIdentifier, nextChallenge } = await signInAndBind();
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 11 * MINUTE);

		const stale = await refresh(
			browser,
			sessionIdentifier,
			await browser.sign(nextChallenge!),
		);
		expect(stale.status).toBe(403);
		expect(readRefreshChallenge(stale)).toEqual(expect.any(String));
		expect((await renew(browser, sessionIdentifier)).status).toBe(200);
	});

	it("refuses to be embedded on every refresh response", async () => {
		const { signInAndBind, refresh, send } = await setup();
		const { browser, sessionIdentifier } = await signInAndBind();

		const unsigned = await refresh(browser, sessionIdentifier);
		const signed = await refresh(
			browser,
			sessionIdentifier,
			await browser.sign(readRefreshChallenge(unsigned)!),
		);
		await send(browser, "/sign-out", { method: "POST", body: {} });
		const ended = await refresh(browser, sessionIdentifier);

		expect([unsigned.status, signed.status, ended.status]).toEqual([
			403, 200, 200,
		]);
		for (const response of [unsigned, signed, ended]) {
			expect(response.headers.get("x-frame-options")).toBe("DENY");
		}
	});

	it("asks again instead of ending the session on a bad or replayed proof", async () => {
		const { signInAndBind, refresh } = await setup();
		const { browser, sessionIdentifier } = await signInAndBind();
		const challenge = readRefreshChallenge(
			await refresh(browser, sessionIdentifier),
		)!;
		const proof = await browser.sign(challenge);
		expect((await refresh(browser, sessionIdentifier, proof)).status).toBe(200);

		const replayed = await refresh(browser, sessionIdentifier, proof);
		expect(replayed.status).toBe(403);
		expect(readRefreshChallenge(replayed)).not.toBe(challenge);

		const other = await createBrowser();
		const forged = await refresh(
			browser,
			sessionIdentifier,
			await other.sign(readRefreshChallenge(replayed)!),
		);
		expect(forged.status).toBe(403);
	});

	it("asks again when a refresh proof carries its own key or a non-string jti", async () => {
		const { signInAndBind, refresh } = await setup();
		const { browser, sessionIdentifier } = await signInAndBind();
		const challenge = readRefreshChallenge(
			await refresh(browser, sessionIdentifier),
		)!;

		for (const proof of [
			await browser.sign(challenge, { jwk: browser.publicJwk }),
			await browser.sign([challenge]),
		]) {
			const response = await refresh(browser, sessionIdentifier, proof);
			expect(response.status).toBe(403);
			expect(readRefreshChallenge(response)).toEqual(expect.any(String));
		}
		// Neither proof used the challenge up, so only their shape refused them.
		const signed = await refresh(
			browser,
			sessionIdentifier,
			await browser.sign(challenge),
		);
		expect(signed.status).toBe(200);
	});

	it("ends the browser's session when the session is gone", async () => {
		const { signInAndBind, refresh, send, bindingOf } = await setup();
		const { browser, sessionIdentifier } = await signInAndBind();
		await send(browser, "/sign-out", { method: "POST", body: {} });
		expect(await bindingOf(sessionIdentifier)).toBeNull();

		const response = await refresh(browser, sessionIdentifier);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			session_identifier: sessionIdentifier,
			continue: false,
		});

		const unknown = await refresh(browser, "not-a-session");
		expect(await unknown.json()).toEqual({
			session_identifier: "not-a-session",
			continue: false,
		});
	});

	it("expires the bound cookie when the browser signs out", async () => {
		const { signInAndBind, send } = await setup();
		const { browser } = await signInAndBind();
		const name = boundCookieName(browser.jar)!;

		const response = await send(browser, "/sign-out", {
			method: "POST",
			body: {},
		});
		expect(
			parseSetCookieHeader(response.headers.get("set-cookie") ?? "").get(name),
		).toMatchObject({ value: "", "max-age": 0 });
		expect(browser.jar.has(name)).toBe(false);
	});

	it("drops a pending registration offer when the browser signs out", async () => {
		const { auth, testUser, send } = await setup();
		const browser = await createBrowser();
		browser.store(
			await auth.api.signInEmail({
				body: { email: testUser.email, password: testUser.password },
				headers: new Headers({ "sec-fetch-site": "same-origin" }),
				asResponse: true,
			}),
		);
		expect(browser.jar.has("better-auth.dbsc_registration")).toBe(true);

		const response = await send(browser, "/sign-out", {
			method: "POST",
			body: {},
		});
		expect(response.status).toBe(200);
		expect(readRegistrationChallenge(response)).toBeNull();
		expect(browser.jar.has("better-auth.dbsc_registration")).toBe(false);
	});

	it("drops an earlier pending offer when the browser signs in again", async () => {
		const { auth, testUser, signIn, register } = await setup();
		const browser = await createBrowser();
		browser.store(
			await auth.api.signInEmail({
				body: { email: testUser.email, password: testUser.password },
				headers: new Headers({ "sec-fetch-site": "same-origin" }),
				asResponse: true,
			}),
		);
		expect(browser.jar.has("better-auth.dbsc_registration")).toBe(true);

		const response = await signIn(browser);
		const challenge = readRegistrationChallenge(response)!;
		expect(challenge).toEqual(expect.any(String));
		expect(browser.jar.has("better-auth.dbsc_registration")).toBe(false);
		expect((await register(browser, challenge)).status).toBe(200);
	});

	describe.each([
		{ storage: "the database", options: () => ({}) },
		{
			storage: "secondary storage",
			options: () => ({ secondaryStorage: createMemoryStorage().storage }),
		},
	])("with sessions in $storage", ({ options }) => {
		it("keeps the binding for as long as the session lasts", async () => {
			const { signInAndBind, renew, getSession, bindingOf, auth } = await setup(
				options(),
			);
			const { browser, sessionIdentifier } = await signInAndBind();
			const registeredUntil = new Date(
				(await bindingOf(sessionIdentifier))!.expiresAt,
			).getTime();
			vi.useFakeTimers({ toFake: ["Date"] });
			const boundAt = Date.now();

			// Past `updateAge`, so this request extends the session.
			vi.setSystemTime(boundAt + 2 * DAY);
			expect((await renew(browser, sessionIdentifier)).status).toBe(200);
			const { session } = await getSession(browser);
			const extendedUntil = new Date(session.expiresAt).getTime();
			expect(extendedUntil).toBeGreaterThan(registeredUntil);
			expect(
				new Date((await bindingOf(sessionIdentifier))!.expiresAt).getTime(),
			).toBe(extendedUntil);

			vi.setSystemTime(registeredUntil + DAY);
			expect((await renew(browser, sessionIdentifier)).status).toBe(200);
			expect(await getSession(browser)).not.toBeNull();
			expect(
				await auth.api.getSession({
					headers: new Headers({ cookie: withoutBoundCookie(browser) }),
				}),
			).toBeNull();
		});
	});

	it("rejects the bound cookie once it expires", async () => {
		const { signInAndBind, getSession } = await setup();
		const { browser } = await signInAndBind();
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 601 * 1000);

		expect(await getSession(browser)).toBeNull();
	});

	it("logs at debug level when it signs a browser out", async () => {
		const { signInAndBind, getSession, refresh, auth } = await setup();
		const { browser, sessionIdentifier } = await signInAndBind();
		const { session } = await getSession(browser);
		const { logger, internalAdapter, adapter } = await auth.$context;
		const debug = vi.spyOn(logger, "debug");
		const ended = (reason: string) =>
			expect(debug).toHaveBeenCalledWith(
				"dbsc: ended the browser's bound session",
				{ sessionId: session.id, reason },
			);

		browser.jar.delete(boundCookieName(browser.jar)!);
		expect(await getSession(browser)).toBeNull();
		expect(debug).toHaveBeenCalledWith(
			"dbsc: rejected a bound session without a valid bound cookie",
			{ sessionId: session.id },
		);

		await internalAdapter.updateSession(session.token, {
			expiresAt: new Date(Date.now() - 1000),
		});
		await refresh(browser, sessionIdentifier);
		ended("expired");

		// Removed without hooks, so the binding stays behind.
		await adapter.delete({
			model: "session",
			where: [{ field: "token", value: session.token }],
		});
		await refresh(browser, sessionIdentifier);
		ended("not-found");

		await internalAdapter.updateVerificationByIdentifier(
			`dbsc-binding:${session.id}`,
			{
				value: JSON.stringify({
					publicKey: browser.publicJwk,
					token: "not-encrypted",
				}),
			},
		);
		await refresh(browser, sessionIdentifier);
		ended("unreadable-binding");

		await internalAdapter.deleteVerificationByIdentifier(
			`dbsc-binding:${session.id}`,
		);
		await refresh(browser, sessionIdentifier);
		ended("not-bound");
	});

	it("refuses to register twice or with a used challenge", async () => {
		const { signIn, register } = await setup();
		const browser = await createBrowser();
		const challenge = readRegistrationChallenge(await signIn(browser))!;
		expect((await register(browser, challenge)).status).toBe(200);

		expect((await register(browser, challenge)).status).toBe(400);
		expect((await register(browser, "made-up")).status).toBe(400);
	});

	it("refuses registration when the binding cannot be saved", async () => {
		const { signIn, register, getSession, storedSession } = await setup({
			databaseHooks: {
				verification: {
					create: {
						before: async (verification) =>
							verification.identifier.startsWith("dbsc-binding:")
								? false
								: undefined,
					},
				},
			},
		});
		const browser = await createBrowser();
		const challenge = readRegistrationChallenge(await signIn(browser))!;

		const response = await register(browser, challenge);
		expect(response.status).toBe(400);
		expect(boundCookieName(browser.jar)).toBeUndefined();
		expect((await storedSession(browser)).deviceBinding).toBe("pending");
		expect(await getSession(browser)).not.toBeNull();
	});

	it("answers a refresh with a server error when its challenge cannot be stored", async () => {
		let declineChallenges = false;
		const { signInAndBind, refresh, getSession } = await setup({
			databaseHooks: {
				verification: {
					create: {
						before: async (verification) =>
							declineChallenges &&
							verification.identifier.startsWith("dbsc-challenge:")
								? false
								: undefined,
					},
				},
			},
		});
		const { browser, sessionIdentifier } = await signInAndBind();
		declineChallenges = true;

		const response = await refresh(browser, sessionIdentifier);
		expect(response.status).toBe(503);
		expect(readRefreshChallenge(response)).toBeNull();
		expect(await getSession(browser)).not.toBeNull();
	});

	it("does not offer registration when its challenge cannot be stored", async () => {
		const { signIn, getSession, storedSession } = await setup({
			databaseHooks: {
				verification: {
					create: {
						before: async (verification) =>
							verification.identifier.startsWith("dbsc-registration:")
								? false
								: undefined,
					},
				},
			},
		});
		const browser = await createBrowser();

		const response = await signIn(browser);
		expect(response.status).toBe(200);
		expect(readRegistrationChallenge(response)).toBeNull();
		expect(browser.jar.has("better-auth.dbsc_registration")).toBe(false);
		expect((await storedSession(browser)).deviceBinding).toBe("pending");
		expect(await getSession(browser)).not.toBeNull();
	});

	it("rejects a registration proof with the wrong type or a private key", async () => {
		const { signIn, send } = await setup();
		const browser = await createBrowser();
		const challenge = readRegistrationChallenge(await signIn(browser))!;
		const wrongType = await new CompactSign(
			new TextEncoder().encode(JSON.stringify({ jti: challenge })),
		)
			.setProtectedHeader({ alg: "ES256", typ: "JWT", jwk: browser.publicJwk })
			.sign(browser.privateKey);
		const privateJwk = await exportJWK(browser.privateKey);
		const leaked = await browser.sign(challenge, { jwk: privateJwk });

		for (const proof of [wrongType, leaked]) {
			const response = await send(browser, "/dbsc/register", {
				method: "POST",
				headers: { "secure-session-response": proof },
			});
			expect(response.status).toBe(400);
		}
	});

	describe("signing out without the bound cookie", () => {
		async function signOut(
			auth: { handler: (request: Request) => Promise<Response> },
			headers: Record<string, string>,
		) {
			return auth.handler(
				new Request(`${BASE}/sign-out`, {
					method: "POST",
					headers: {
						origin: ORIGIN,
						"content-type": "application/json",
						...headers,
					},
					body: "{}",
				}),
			);
		}

		it("clears that browser's cookies but keeps the session", async () => {
			const { signInAndBind, getSession, auth } = await setup();
			const { browser } = await signInAndBind();
			const token = browser.jar.get("better-auth.session_token");

			const copied = await signOut(auth, {
				cookie: `better-auth.session_token=${token}`,
			});
			expect(copied.status).toBe(200);
			const cleared = parseSetCookieHeader(
				copied.headers.get("set-cookie") ?? "",
			);
			expect(cleared.get("better-auth.session_token")?.value).toBe("");
			expect(await getSession(browser)).not.toBeNull();

			const owner = await signOut(auth, { cookie: browser.cookieHeader() });
			expect(owner.status).toBe(200);
			expect(
				await auth.api.getSession({
					headers: new Headers({ cookie: browser.cookieHeader() }),
				}),
			).toBeNull();
		});

		it("keeps the session when the token is sent as a bearer token", async () => {
			const { signInAndBind, getSession, auth } = await setup({
				plugins: [dbsc(), bearer()],
			});
			const { browser } = await signInAndBind();
			const token = browser.jar.get("better-auth.session_token")!;

			const response = await signOut(auth, {
				authorization: `Bearer ${decodeURIComponent(token)}`,
			});
			expect(response.status).toBe(200);
			expect(await getSession(browser)).not.toBeNull();
		});

		it("keeps the session when the token is sent as a multi-session cookie", async () => {
			const { signInAndBind, getSession, auth } = await setup({
				plugins: [dbsc(), multiSession()],
			});
			const { browser } = await signInAndBind();
			const token = browser.jar.get("better-auth.session_token")!;
			const tokenKey = decodeURIComponent(token).split(".")[0]!.toLowerCase();

			const response = await signOut(auth, {
				cookie: `better-auth.session_token_multi-${tokenKey}=${token}`,
			});
			expect(response.status).toBe(200);
			expect(await getSession(browser)).not.toBeNull();
		});
	});

	it("lets multi-session clear the cookie of a session that ended elsewhere", async () => {
		const { signIn, send, auth } = await setup({
			plugins: [dbsc(), multiSession()],
		});
		const browser = await createBrowser();
		await signIn(browser);
		const first = sessionToken(browser);
		await send(browser, "/sign-up/email", {
			method: "POST",
			body: { email: "second@test.com", password: "password", name: "Second" },
		});
		const cookieName = `better-auth.session_token_multi-${first.toLowerCase()}`;
		const cookie = browser.jar.get(cookieName)!;
		expect(cookie).toEqual(expect.any(String));
		await (await auth.$context).internalAdapter.deleteSession(first);

		const activate = await send(browser, "/multi-session/set-active", {
			method: "POST",
			body: { sessionToken: first },
		});
		expect(activate.status).toBe(401);
		expect(browser.jar.has(cookieName)).toBe(false);

		browser.jar.set(cookieName, cookie);
		const revoke = await send(browser, "/multi-session/revoke", {
			method: "POST",
			body: { sessionToken: first },
		});
		expect(revoke.status).toBe(200);
		expect(browser.jar.has(cookieName)).toBe(false);
	});

	it("does not offer registration when a sign-in cookie is only re-issued", async () => {
		const { signIn, send } = await setup();
		const browser = await createBrowser();
		await signIn(browser);

		const updated = await send(browser, "/update-user", {
			method: "POST",
			body: { name: "Renamed" },
		});
		expect(updated.status).toBe(200);
		expect(updated.headers.get("secure-session-registration")).toBeNull();
	});

	it("offers registration to a session that replaces a bound one", async () => {
		const { signInAndBind, send, getSession, testUser } = await setup({
			plugins: [dbsc(), twoFactor({ otpOptions: { sendOTP: async () => {} } })],
		});
		const { browser } = await signInAndBind();

		const enabled = await send(browser, "/two-factor/enable", {
			method: "POST",
			body: { password: testUser.password, method: "otp" },
		});
		expect(enabled.status).toBe(200);
		expect(readRegistrationChallenge(enabled)).toEqual(expect.any(String));
		const session = await getSession(browser);
		expect(session?.session.deviceBinding).toBe("pending");
	});

	it("leaves unbound sessions working", async () => {
		const { signIn, getSession } = await setup();
		const browser = await createBrowser();
		await signIn(browser);

		expect(await getSession(browser)).not.toBeNull();
	});

	it("does not offer registration to non-browser clients", async () => {
		const { auth, testUser } = await setup();
		const response = await auth.handler(
			new Request(`${BASE}/sign-in/email`, {
				method: "POST",
				headers: { origin: ORIGIN, "content-type": "application/json" },
				body: JSON.stringify({
					email: testUser.email,
					password: testUser.password,
				}),
			}),
		);

		expect(response.headers.get("secure-session-registration")).toBeNull();
		expect(response.headers.get("set-cookie")).not.toContain(
			"dbsc_registration",
		);
	});

	it("defers the offer for a server-side sign-in to the next browser request", async () => {
		const { auth, testUser, send, register } = await setup();
		const browser = await createBrowser();
		const signedIn = await auth.api.signInEmail({
			body: { email: testUser.email, password: testUser.password },
			headers: new Headers({ "sec-fetch-site": "same-origin" }),
			asResponse: true,
		});
		expect(signedIn.headers.get("secure-session-registration")).toBeNull();
		browser.store(signedIn);
		expect(browser.jar.has("better-auth.dbsc_registration")).toBe(true);

		const next = await send(browser, "/get-session");
		const challenge = readRegistrationChallenge(next)!;
		expect(challenge).toEqual(expect.any(String));
		expect(browser.jar.has("better-auth.dbsc_registration")).toBe(false);
		expect((await register(browser, challenge)).status).toBe(200);
	});

	it.each([
		["a thrown redirect", "/test/thrown-redirect"],
		["a redirect response", "/test/redirect-response"],
	])("defers the offer when the sign-in answers with %s", async (_, path) => {
		const { send, register } = await setup({
			plugins: [dbsc(), redirectingSignIn("test@test.com")],
		});
		const browser = await createBrowser();

		const response = await send(browser, path);
		expect(response.status).toBeGreaterThanOrEqual(300);
		expect(response.status).toBeLessThan(400);
		expect(response.headers.get("secure-session-registration")).toBeNull();
		expect(browser.jar.has("better-auth.dbsc_registration")).toBe(true);

		const challenge = readRegistrationChallenge(
			await send(browser, "/get-session"),
		)!;
		expect((await register(browser, challenge)).status).toBe(200);
	});

	it("lets pages on trusted hosts of the same site trigger a refresh", async () => {
		const { signInAndBind } = await setup({
			trustedOrigins: ["*.localhost", "https://appleid.apple.com"],
		});
		const { instructions } = await signInAndBind();

		expect(instructions.allowed_refresh_initiators).toEqual(["*.localhost"]);
	});

	it("lets allowedRefreshInitiators replace the trusted hosts", async () => {
		const { signInAndBind } = await setup({
			trustedOrigins: ["*.localhost"],
			plugins: [dbsc({ allowedRefreshInitiators: ["accounts.example.com"] })],
		});
		const { instructions } = await signInAndBind();

		expect(instructions.allowed_refresh_initiators).toEqual([
			"accounts.example.com",
		]);
	});

	it("lets Chrome call its endpoints without an Origin header while the origin check stays on", async () => {
		const { signIn, register, refresh, send } = await setup({
			advanced: { disableOriginCheck: false },
		});
		const browser = await createBrowser();
		const challenge = readRegistrationChallenge(await signIn(browser))!;

		const registration = await register(browser, challenge, { origin: null });
		expect(registration.status).toBe(200);
		const { session_identifier: sessionIdentifier } = await registration.json();
		const unsigned = await refresh(browser, sessionIdentifier, undefined, {
			origin: null,
		});
		const refreshChallenge = readRefreshChallenge(unsigned)!;
		expect(refreshChallenge).toEqual(expect.any(String));
		const signed = await refresh(
			browser,
			sessionIdentifier,
			await browser.sign(refreshChallenge),
			{ origin: null },
		);
		expect(signed.status).toBe(200);

		const update = await send(browser, "/update-user", {
			method: "POST",
			body: { name: "Renamed" },
			origin: null,
		});
		expect(update.status).toBe(403);
		expect((await update.json()).code).toBe("MISSING_OR_NULL_ORIGIN");
	});

	it("binds, renews, and enforces sessions kept in secondary storage", async () => {
		const memory = createMemoryStorage();
		const { signInAndBind, renew, getSession, refresh, send, auth } =
			await setup({ secondaryStorage: memory.storage });
		const { browser, sessionIdentifier } = await signInAndBind();
		const binding = memory.get(
			`verification:dbsc-binding:${sessionIdentifier}`,
		);
		expect(binding).toEqual(expect.any(String));
		expect(binding).not.toContain(sessionToken(browser));

		expect((await renew(browser, sessionIdentifier)).status).toBe(200);
		expect((await getSession(browser)).session.deviceBinding).toBe("bound");
		expect(
			await auth.api.getSession({
				headers: new Headers({ cookie: withoutBoundCookie(browser) }),
			}),
		).toBeNull();

		await send(browser, "/sign-out", { method: "POST", body: {} });
		expect(await (await refresh(browser, sessionIdentifier)).json()).toEqual({
			session_identifier: sessionIdentifier,
			continue: false,
		});
	});

	it("limits registrations per client IP more tightly than refreshes", async () => {
		const { send } = await setup({ rateLimit: { enabled: true } });
		const browser = await createBrowser();
		async function statuses(path: string, count: number) {
			const seen: number[] = [];
			for (let i = 0; i < count; i++) {
				const response = await send(browser, path, {
					method: "POST",
					headers: {
						"x-forwarded-for": "203.0.113.7",
						"sec-secure-session-id": "unknown-session",
					},
				});
				seen.push(response.status);
			}
			return seen;
		}

		expect((await statuses("/dbsc/register", 121)).at(-1)).toBe(429);
		expect(await statuses("/dbsc/refresh", 150)).not.toContain(429);
	});

	it("rejects unsupported configurations at startup", async () => {
		expect(() => dbsc({ boundCookieMaxAge: 120 })).toThrow(/at least 300/);
		expect(() => dbsc({ boundCookieMaxAge: 600.5 })).toThrow(/whole number/);
		expect(() => dbsc({ boundCookieMaxAge: Number.POSITIVE_INFINITY })).toThrow(
			/whole number/,
		);
		expect(() =>
			dbsc({ allowedRefreshInitiators: ["https://app.example.com"] }),
		).toThrow(/allowedRefreshInitiators/);
		await expect(
			getTestInstance({
				plugins: [dbsc()],
				advanced: { defaultCookieAttributes: { partitioned: true } },
			}),
		).rejects.toThrow(/partitioned/);
		await expect(
			getTestInstance({
				plugins: [dbsc()],
				advanced: { defaultCookieAttributes: { domain: "localhost" } },
			}),
		).rejects.toThrow(/Domain/);
		await expect(
			getTestInstance({
				plugins: [dbsc()],
				advanced: {
					crossSubDomainCookies: { enabled: true, domain: "example.com" },
				},
			}),
		).rejects.toThrow(/crossSubDomainCookies/);
	});
});
