import {
	createAuthMiddleware,
	getSessionFromCtx,
	markSessionOutsideStore,
} from "better-auth/api";
import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import { describe, expect, it, vi } from "vitest";
import { oauthProvider } from "./oauth";

const BASE_URL = "http://localhost:3000";
const REDIRECT_URI = "https://rp.example.com/callback";
const RESOURCE_ID = "https://api.example.com/v1";

/**
 * @see https://github.com/better-auth/better-auth/issues/10232
 */
describe("OAuth Provider authoritative session reads", () => {
	async function setup() {
		const instance = await getTestInstance({
			baseURL: BASE_URL,
			trustedOrigins: [BASE_URL, "https://rp.example.com"],
			session: {
				cookieCache: {
					enabled: true,
					maxAge: 300,
				},
			},
			hooks: {
				// Simulate an earlier hook populating ctx.context.session from the
				// cookie cache before OAuth routes execute.
				before: createAuthMiddleware(async (ctx) => {
					await getSessionFromCtx(ctx);
				}),
			},
			plugins: [
				jwt(),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					allowDynamicClientRegistration: true,
					allowUnauthenticatedClientRegistration: false,
					scopes: ["openid", "profile", "email", "offline_access"],
				}),
			],
		});

		const { headers, user } = await instance.signInWithTestUser();
		const sessionRes = await instance.auth.api.getSession({
			headers,
			returnHeaders: true,
		});
		const refreshedSetCookie = sessionRes.headers.get("set-cookie");
		if (refreshedSetCookie) {
			const existing = headers.get("cookie") ?? "";
			const extraCookies = refreshedSetCookie
				.split(/,(?=\s*[^;]+=)/)
				.map((part) => part.split(";")[0]?.trim())
				.filter(Boolean);
			headers.set(
				"cookie",
				[existing, ...extraCookies].filter(Boolean).join("; "),
			);
		}
		expect(headers.get("cookie")).toContain("session_data");
		return { ...instance, headers, user };
	}

	async function revokeUserSessions(
		auth: Awaited<ReturnType<typeof setup>>["auth"],
		userId: string,
		headers: Headers,
	) {
		const ctx = await auth.$context;
		await ctx.internalAdapter.deleteUserSessions(userId);
		// Confirm the cookie cache is still serving the revoked session to
		// non-authoritative session reads.
		expect(await auth.api.getSession({ headers })).not.toBeNull();
	}

	it("rejects revoked cached sessions on authorize, consent, and continue routes", async () => {
		const { auth, headers, user } = await setup();

		const client = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [REDIRECT_URI],
				skip_consent: true,
			},
		});

		const authorizeParams = new URLSearchParams({
			response_type: "code",
			client_id: client.client_id,
			redirect_uri: REDIRECT_URI,
			scope: "openid profile",
			state: "state-1",
			code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
			code_challenge_method: "S256",
		});

		// Baseline: active session receives an authorization code.
		const activeAuthRes = await auth.handler(
			new Request(
				`${BASE_URL}/api/auth/oauth2/authorize?${authorizeParams.toString()}`,
				{ method: "GET", headers },
			),
		);
		expect(activeAuthRes.status).toBe(302);
		expect(activeAuthRes.headers.get("location")).toContain("code=");

		await revokeUserSessions(auth, user.id, headers);

		// Revoked cached session must not receive an authorization code.
		const revokedAuthRes = await auth.handler(
			new Request(
				`${BASE_URL}/api/auth/oauth2/authorize?${authorizeParams.toString()}`,
				{ method: "GET", headers },
			),
		);
		expect(revokedAuthRes.status).toBe(302);
		expect(revokedAuthRes.headers.get("location")).not.toContain("code=");
		expect(revokedAuthRes.headers.get("location")).toContain("/login");

		const promptNoneParams = new URLSearchParams(authorizeParams);
		promptNoneParams.set("prompt", "none");
		const promptNoneRes = await auth.handler(
			new Request(
				`${BASE_URL}/api/auth/oauth2/authorize?${promptNoneParams.toString()}`,
				{ method: "GET", headers },
			),
		);
		expect(promptNoneRes.status).toBe(302);
		expect(promptNoneRes.headers.get("location")).toContain(
			"error=login_required",
		);

		const consentRes = await auth.handler(
			new Request(`${BASE_URL}/api/auth/oauth2/consent`, {
				method: "POST",
				headers: {
					cookie: headers.get("cookie") ?? "",
					"content-type": "application/json",
				},
				body: JSON.stringify({ accept: true }),
			}),
		);
		expect(consentRes.status).toBe(401);

		const continueRes = await auth.handler(
			new Request(`${BASE_URL}/api/auth/oauth2/continue`, {
				method: "POST",
				headers: {
					cookie: headers.get("cookie") ?? "",
					"content-type": "application/json",
				},
				body: JSON.stringify({ postLogin: true }),
			}),
		);
		expect(continueRes.status).toBe(401);
	});

	it("rejects revoked cached sessions on dynamic registration and client management routes", async () => {
		const { auth, headers, user } = await setup();

		const created = await auth.api.createOAuthClient({
			headers,
			body: {
				redirect_uris: [REDIRECT_URI],
				client_name: "Initial Client",
			},
		});

		await revokeUserSessions(auth, user.id, headers);

		const cookieHeader = headers.get("cookie") ?? "";
		const jsonHeaders = {
			cookie: cookieHeader,
			"content-type": "application/json",
		};

		const registerRes = await auth.handler(
			new Request(`${BASE_URL}/api/auth/oauth2/register`, {
				method: "POST",
				headers: jsonHeaders,
				body: JSON.stringify({
					redirect_uris: [REDIRECT_URI],
					client_name: "Revoked Dynamic Client",
				}),
			}),
		);
		expect(registerRes.status).toBe(401);

		const createRes = await auth.handler(
			new Request(`${BASE_URL}/api/auth/oauth2/create-client`, {
				method: "POST",
				headers: jsonHeaders,
				body: JSON.stringify({
					redirect_uris: [REDIRECT_URI],
					client_name: "Revoked Client",
				}),
			}),
		);
		expect(createRes.status).toBe(401);

		const getRes = await auth.handler(
			new Request(
				`${BASE_URL}/api/auth/oauth2/get-client?client_id=${encodeURIComponent(created.client_id)}`,
				{ method: "GET", headers },
			),
		);
		expect(getRes.status).toBe(401);

		const listRes = await auth.handler(
			new Request(`${BASE_URL}/api/auth/oauth2/get-clients`, {
				method: "GET",
				headers,
			}),
		);
		expect(listRes.status).toBe(401);

		const publicRes = await auth.handler(
			new Request(
				`${BASE_URL}/api/auth/oauth2/public-client?client_id=${encodeURIComponent(created.client_id)}`,
				{ method: "GET", headers },
			),
		);
		expect(publicRes.status).toBe(401);

		const updateRes = await auth.handler(
			new Request(`${BASE_URL}/api/auth/oauth2/update-client`, {
				method: "POST",
				headers: jsonHeaders,
				body: JSON.stringify({
					client_id: created.client_id,
					update: { client_name: "Hijacked" },
				}),
			}),
		);
		expect(updateRes.status).toBe(401);

		const rotateRes = await auth.handler(
			new Request(`${BASE_URL}/api/auth/oauth2/client/rotate-secret`, {
				method: "POST",
				headers: jsonHeaders,
				body: JSON.stringify({ client_id: created.client_id }),
			}),
		);
		expect(rotateRes.status).toBe(401);

		const deleteRes = await auth.handler(
			new Request(`${BASE_URL}/api/auth/oauth2/delete-client`, {
				method: "POST",
				headers: jsonHeaders,
				body: JSON.stringify({ client_id: created.client_id }),
			}),
		);
		expect(deleteRes.status).toBe(401);

		// SERVER_ONLY admin client endpoints also enforce authoritative sessions.
		await expect(
			auth.api.adminCreateOAuthClient({
				headers,
				body: { redirect_uris: [REDIRECT_URI] },
			}),
		).rejects.toMatchObject({ statusCode: 401 });

		await expect(
			auth.api.adminUpdateOAuthClient({
				headers,
				body: {
					client_id: created.client_id,
					update: { client_name: "Hijacked Admin" },
				},
			}),
		).rejects.toMatchObject({ statusCode: 401 });
	});

	it("rejects revoked cached sessions on consent and admin resource management routes", async () => {
		const { auth, headers, user } = await setup();

		const created = await auth.api.adminCreateOAuthClient({
			headers,
			body: { redirect_uris: [REDIRECT_URI] },
		});

		const ctx = await auth.$context;
		const consent = await ctx.adapter.create<{
			id: string;
			clientId: string;
			userId: string;
			scopes: string[];
			createdAt: Date;
			updatedAt: Date;
		}>({
			model: "oauthConsent",
			data: {
				clientId: created.client_id,
				userId: user.id,
				scopes: ["openid", "profile"],
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});

		await auth.api.adminCreateOAuthResource({
			headers,
			body: {
				identifier: RESOURCE_ID,
				name: "Example API",
			},
		});

		await revokeUserSessions(auth, user.id, headers);

		const jsonHeaders = {
			cookie: headers.get("cookie") ?? "",
			"content-type": "application/json",
		};

		const getConsentRes = await auth.handler(
			new Request(
				`${BASE_URL}/api/auth/oauth2/get-consent?id=${encodeURIComponent(consent.id)}`,
				{ method: "GET", headers },
			),
		);
		expect(getConsentRes.status).toBe(401);

		const listConsentsRes = await auth.handler(
			new Request(`${BASE_URL}/api/auth/oauth2/get-consents`, {
				method: "GET",
				headers,
			}),
		);
		expect(listConsentsRes.status).toBe(401);

		const updateConsentRes = await auth.handler(
			new Request(`${BASE_URL}/api/auth/oauth2/update-consent`, {
				method: "POST",
				headers: jsonHeaders,
				body: JSON.stringify({
					id: consent.id,
					update: { scopes: ["openid"] },
				}),
			}),
		);
		expect(updateConsentRes.status).toBe(401);

		const deleteConsentRes = await auth.handler(
			new Request(`${BASE_URL}/api/auth/oauth2/delete-consent`, {
				method: "POST",
				headers: jsonHeaders,
				body: JSON.stringify({ id: consent.id }),
			}),
		);
		expect(deleteConsentRes.status).toBe(401);

		await expect(
			auth.api.adminCreateOAuthResource({
				headers,
				body: { identifier: "https://api.example.com/v2", name: "Revoked API" },
			}),
		).rejects.toMatchObject({ statusCode: 401 });

		await expect(
			auth.api.adminListOAuthResources({ headers }),
		).rejects.toMatchObject({ statusCode: 401 });

		await expect(
			auth.api.adminGetOAuthResource({
				headers,
				params: { identifier: encodeURIComponent(RESOURCE_ID) },
			}),
		).rejects.toMatchObject({ statusCode: 401 });

		await expect(
			auth.api.adminUpdateOAuthResource({
				headers,
				params: { identifier: encodeURIComponent(RESOURCE_ID) },
				body: { name: "Hijacked API" },
			}),
		).rejects.toMatchObject({ statusCode: 401 });

		await expect(
			auth.api.adminLinkClientResource({
				headers,
				params: {
					identifier: encodeURIComponent(RESOURCE_ID),
					client_id: created.client_id,
				},
			}),
		).rejects.toMatchObject({ statusCode: 401 });

		await expect(
			auth.api.adminUnlinkClientResource({
				headers,
				params: {
					identifier: encodeURIComponent(RESOURCE_ID),
					client_id: created.client_id,
				},
			}),
		).rejects.toMatchObject({ statusCode: 401 });

		await expect(
			auth.api.adminDeleteOAuthResource({
				headers,
				params: { identifier: encodeURIComponent(RESOURCE_ID) },
			}),
		).rejects.toMatchObject({ statusCode: 401 });
	});

	it("preserves explicitly marked outside-store request sessions on management routes", async () => {
		const syntheticToken = "synthetic-api-key-session-token";
		let syntheticUserId = "";
		const instance = await getTestInstance({
			baseURL: BASE_URL,
			trustedOrigins: [BASE_URL, "https://rp.example.com"],
			session: {
				cookieCache: {
					enabled: true,
					maxAge: 300,
				},
			},
			hooks: {
				before: createAuthMiddleware(async (ctx) => {
					if (ctx.headers?.get("x-api-key") === "valid-key") {
						const now = new Date();
						await markSessionOutsideStore(syntheticToken);
						ctx.context.session = {
							session: {
								id: "synthetic-session-id",
								token: syntheticToken,
								userId: syntheticUserId,
								expiresAt: new Date(now.getTime() + 60_000),
								createdAt: now,
								updatedAt: now,
							},
							user: {
								id: syntheticUserId,
								email: "synthetic@example.com",
								name: "Synthetic User",
								emailVerified: true,
								createdAt: now,
								updatedAt: now,
							},
						};
					}
				}),
			},
			plugins: [
				jwt(),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					allowDynamicClientRegistration: true,
					allowUnauthenticatedClientRegistration: false,
				}),
			],
		});

		const { user } = await instance.signInWithTestUser();
		syntheticUserId = user.id;

		const keyHeaders = new Headers({ "x-api-key": "valid-key" });
		const created = await instance.auth.api.createOAuthClient({
			headers: keyHeaders,
			body: {
				redirect_uris: [REDIRECT_URI],
				client_name: "API Key Client",
			},
		});
		expect(created.client_id).toBeDefined();

		const listed = await instance.auth.api.getOAuthClients({
			headers: keyHeaders,
		});
		expect(listed?.some((c) => c.client_id === created.client_id)).toBe(true);
	});

	it("keeps prompt=login redirecting to login when a cookie-cached session is due for refresh", async () => {
		const instance = await getTestInstance({
			baseURL: BASE_URL,
			trustedOrigins: [BASE_URL, "https://rp.example.com"],
			session: {
				expiresIn: 600,
				updateAge: 60,
				cookieCache: {
					enabled: true,
					maxAge: 300,
				},
			},
			plugins: [
				jwt(),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					scopes: ["openid", "profile"],
				}),
			],
		});

		const { headers, user } = await instance.signInWithTestUser();
		const sessionRes = await instance.auth.api.getSession({
			headers,
			returnHeaders: true,
		});
		const refreshedSetCookie = sessionRes.headers.get("set-cookie");
		if (refreshedSetCookie) {
			const existing = headers.get("cookie") ?? "";
			const extraCookies = refreshedSetCookie
				.split(/,(?=\s*[^;]+=)/)
				.map((part) => part.split(";")[0]?.trim())
				.filter(Boolean);
			headers.set(
				"cookie",
				[existing, ...extraCookies].filter(Boolean).join("; "),
			);
		}
		expect(headers.get("cookie")).toContain("session_data");

		const client = await instance.auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [REDIRECT_URI],
				skip_consent: true,
			},
		});

		// Age the session in the store so it is past `updateAge` (60s) and due
		// for refresh on a normal store-backed session read.
		const ctx = await instance.auth.$context;
		const sessions = await ctx.internalAdapter.listSessions(user.id);
		expect(sessions.length).toBeGreaterThan(0);
		await ctx.adapter.update({
			model: "session",
			where: [{ field: "id", value: sessions[0]!.id }],
			update: {
				expiresAt: new Date(Date.now() + 300_000),
				updatedAt: new Date(Date.now() - 120_000),
			},
		});

		const authorizeParams = new URLSearchParams({
			response_type: "code",
			client_id: client.client_id,
			redirect_uri: REDIRECT_URI,
			scope: "openid profile",
			state: "state-refresh",
			prompt: "login",
			code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
			code_challenge_method: "S256",
		});

		const res = await instance.auth.handler(
			new Request(
				`${BASE_URL}/api/auth/oauth2/authorize?${authorizeParams.toString()}`,
				{ method: "GET", headers },
			),
		);
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toContain("/login");
		expect(res.headers.get("location")).not.toContain("code=");
		expect(res.headers.get("set-cookie") ?? "").not.toContain("session_token=");
	});

	it("reuses the middleware-resolved authoritative session without repeating store lookups", async () => {
		const { auth, headers } = await setup();

		const created = await auth.api.createOAuthClient({
			headers,
			body: {
				redirect_uris: [REDIRECT_URI],
				client_name: "Dedup Lookup Client",
			},
		});

		const ctx = await auth.$context;
		const findSessionSpy = vi.spyOn(ctx.internalAdapter, "findSession");

		const res = await auth.handler(
			new Request(
				`${BASE_URL}/api/auth/oauth2/get-client?client_id=${encodeURIComponent(created.client_id)}`,
				{ method: "GET", headers },
			),
		);
		expect(res.status).toBe(200);
		expect(findSessionSpy).toHaveBeenCalledTimes(1);
		findSessionSpy.mockRestore();
	});
});
