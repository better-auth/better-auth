import {
	createAuthMiddleware,
	getSessionFromCtx,
	markSessionOutsideStore,
} from "better-auth/api";
import { getTestInstance } from "better-auth/test";
import { describe, expect, it } from "vitest";
import { sso } from ".";

const testSAMLProvider = {
	providerId: "acme-saml",
	issuer: "https://saml.acme.example",
	domain: "saml.acme.example",
	samlConfig: {
		entryPoint: "https://saml.acme.example/sso",
		cert: "-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA\n-----END CERTIFICATE-----",
		callbackUrl: "http://localhost:3000/api/auth/sso/saml2/sp/acs/acme-saml",
		idpMetadata: {
			entityID: "https://saml.acme.example",
			singleSignOnService: [
				{
					Binding: "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect",
					Location: "https://saml.acme.example/sso",
				},
			],
			singleLogoutService: [
				{
					Binding: "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect",
					Location: "https://saml.acme.example/slo",
				},
			],
		},
	},
};

/**
 * @see https://github.com/better-auth/better-auth/issues/10232
 */
describe("SSO authoritative session reads", () => {
	async function setup() {
		const instance = await getTestInstance({
			baseURL: "http://localhost:3000",
			trustedOrigins: ["http://localhost:3000", "https://idp.acme.example"],
			session: {
				cookieCache: {
					enabled: true,
					maxAge: 300,
				},
			},
			hooks: {
				// Simulate an earlier hook that populates ctx.context.session from the
				// cookie cache before the SSO route runs.
				before: createAuthMiddleware(async (ctx) => {
					await getSessionFromCtx(ctx);
				}),
			},
			plugins: [
				sso({
					domainVerification: {
						enabled: true,
					},
					saml: {
						enableSingleLogout: true,
					},
				}),
			],
		});

		const { headers, user } = await instance.signInWithTestUser();
		// Ensure the signed cookie cache cookie is populated on headers.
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
		// Confirm the signed cookie cache still serves the revoked session on
		// ordinary non-authoritative reads.
		expect(await auth.api.getSession({ headers })).not.toBeNull();
	}

	it("rejects revoked cached sessions on register, list, get, update, and delete provider routes", async () => {
		const { auth, headers, user } = await setup();

		// Baseline: active session can register, list, and get a provider.
		const registered = await auth.api.registerSSOProvider({
			body: testSAMLProvider,
			headers,
		});
		expect(registered.providerId).toBe(testSAMLProvider.providerId);

		const listed = await auth.api.listSSOProviders({ headers });
		expect(listed.providers).toHaveLength(1);

		const fetched = await auth.api.getSSOProvider({
			query: { providerId: testSAMLProvider.providerId },
			headers,
		});
		expect(fetched.providerId).toBe(testSAMLProvider.providerId);

		// Revoke session in the store while keeping the signed cookie cache intact.
		await revokeUserSessions(auth, user.id, headers);

		const registerRes = await auth.handler(
			new Request("http://localhost:3000/api/auth/sso/register", {
				method: "POST",
				headers: {
					cookie: headers.get("cookie") ?? "",
					"content-type": "application/json",
				},
				body: JSON.stringify({
					...testSAMLProvider,
					providerId: "revoked-saml",
					domain: "revoked.example",
				}),
			}),
		);
		expect(registerRes.status).toBe(401);

		const listRes = await auth.handler(
			new Request("http://localhost:3000/api/auth/sso/providers", {
				method: "GET",
				headers,
			}),
		);
		expect(listRes.status).toBe(401);

		const getRes = await auth.handler(
			new Request(
				`http://localhost:3000/api/auth/sso/get-provider?providerId=${testSAMLProvider.providerId}`,
				{
					method: "GET",
					headers,
				},
			),
		);
		expect(getRes.status).toBe(401);

		const updateRes = await auth.handler(
			new Request("http://localhost:3000/api/auth/sso/update-provider", {
				method: "POST",
				headers: {
					cookie: headers.get("cookie") ?? "",
					"content-type": "application/json",
				},
				body: JSON.stringify({
					providerId: testSAMLProvider.providerId,
					domain: "hijacked.example",
				}),
			}),
		);
		expect(updateRes.status).toBe(401);

		const deleteRes = await auth.handler(
			new Request("http://localhost:3000/api/auth/sso/delete-provider", {
				method: "POST",
				headers: {
					cookie: headers.get("cookie") ?? "",
					"content-type": "application/json",
				},
				body: JSON.stringify({
					providerId: testSAMLProvider.providerId,
				}),
			}),
		);
		expect(deleteRes.status).toBe(401);
	});

	it("rejects revoked cached sessions on domain verification routes", async () => {
		const { auth, headers, user } = await setup();

		await auth.api.registerSSOProvider({
			body: testSAMLProvider,
			headers,
		});

		await revokeUserSessions(auth, user.id, headers);

		const requestRes = await auth.handler(
			new Request(
				"http://localhost:3000/api/auth/sso/request-domain-verification",
				{
					method: "POST",
					headers: {
						cookie: headers.get("cookie") ?? "",
						"content-type": "application/json",
					},
					body: JSON.stringify({
						providerId: testSAMLProvider.providerId,
					}),
				},
			),
		);
		expect(requestRes.status).toBe(401);

		const verifyRes = await auth.handler(
			new Request("http://localhost:3000/api/auth/sso/verify-domain", {
				method: "POST",
				headers: {
					cookie: headers.get("cookie") ?? "",
					"content-type": "application/json",
				},
				body: JSON.stringify({
					providerId: testSAMLProvider.providerId,
				}),
			}),
		);
		expect(verifyRes.status).toBe(401);
	});

	it("rejects revoked cached sessions on SP-initiated SLO and SAML ACS GET redirect", async () => {
		const { auth, headers, user } = await setup();

		await auth.api.registerSSOProvider({
			body: testSAMLProvider,
			headers,
		});

		// Active session can follow the GET post-auth redirect on ACS.
		const activeAcsRes = await auth.handler(
			new Request(
				"http://localhost:3000/api/auth/sso/saml2/sp/acs/acme-saml?RelayState=http://localhost:3000/dashboard",
				{
					method: "GET",
					headers,
				},
			),
		);
		expect(activeAcsRes.status).toBe(302);
		expect(activeAcsRes.headers.get("location")).toBe(
			"http://localhost:3000/dashboard",
		);

		await revokeUserSessions(auth, user.id, headers);

		const sloRes = await auth.handler(
			new Request("http://localhost:3000/api/auth/sso/saml2/logout/acme-saml", {
				method: "POST",
				headers: {
					cookie: headers.get("cookie") ?? "",
					"content-type": "application/json",
				},
				body: JSON.stringify({}),
			}),
		);
		expect(sloRes.status).toBe(401);

		const revokedAcsRes = await auth.handler(
			new Request(
				"http://localhost:3000/api/auth/sso/saml2/sp/acs/acme-saml?RelayState=http://localhost:3000/dashboard",
				{
					method: "GET",
					headers,
				},
			),
		);
		expect(revokedAcsRes.status).toBe(302);
		expect(revokedAcsRes.headers.get("location")).toContain(
			"error=invalid_request",
		);
	});

	it("preserves explicitly marked outside-store request sessions on SSO management routes", async () => {
		const syntheticToken = "synthetic-sso-api-key-token";
		let syntheticUserId = "";
		const instance = await getTestInstance({
			baseURL: "http://localhost:3000",
			trustedOrigins: ["http://localhost:3000"],
			session: {
				cookieCache: {
					enabled: true,
					maxAge: 300,
				},
			},
			hooks: {
				before: createAuthMiddleware(async (ctx) => {
					if (ctx.headers?.get("x-api-key") === "valid-sso-key") {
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
				sso({
					domainVerification: {
						enabled: true,
					},
				}),
			],
		});

		const { user } = await instance.signInWithTestUser();
		syntheticUserId = user.id;

		const keyHeaders = new Headers({ "x-api-key": "valid-sso-key" });
		const registered = await instance.auth.api.registerSSOProvider({
			body: testSAMLProvider,
			headers: keyHeaders,
		});
		expect(registered.providerId).toBe(testSAMLProvider.providerId);

		const listed = await instance.auth.api.listSSOProviders({
			headers: keyHeaders,
		});
		expect(listed.providers).toHaveLength(1);

		const verification = await instance.auth.api.requestDomainVerification({
			body: { providerId: testSAMLProvider.providerId },
			headers: keyHeaders,
		});
		expect(verification.domainVerificationToken).toBeDefined();

		await instance.auth.api.deleteSSOProvider({
			body: { providerId: testSAMLProvider.providerId },
			headers: keyHeaders,
		});
	});
});
