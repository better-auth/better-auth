import { APIError } from "@better-auth/core/error";
import { betterFetch } from "@better-fetch/fetch";
import type { ClientAssertionGetter } from "better-auth";
import { createAuthClient } from "better-auth/client";
import { organization } from "better-auth/plugins";
import { getTestInstance } from "better-auth/test";
import {
	createLocalJWKSet,
	decodeProtectedHeader,
	exportJWK,
	exportPKCS8,
	generateKeyPair,
	importJWK,
	jwtVerify,
	SignJWT,
} from "jose";
import { OAuth2Server } from "oauth2-mock-server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getAuthStateVerificationIdentifier } from "../../better-auth/src/state";
import { sso } from ".";
import { ssoClient } from "./client";
import type { SSOOptions } from "./types";

const server = new OAuth2Server();

const mlDsaSupported = await generateKeyPair("ML-DSA-65").then(
	() => true,
	() => false,
);

describe("SSO", async () => {
	const { auth, signInWithTestUser, customFetchImpl, cookieSetter } =
		await getTestInstance({
			trustedOrigins: ["http://localhost:8080"],
			plugins: [sso(), organization()],
		});

	const authClient = createAuthClient({
		plugins: [ssoClient()],
		baseURL: "http://localhost:3000",
		fetchOptions: {
			customFetchImpl,
		},
	});

	beforeAll(async () => {
		await server.issuer.keys.generate("RS256");
		server.issuer.on;
		await server.start(8080, "localhost");
		console.log("Issuer URL:", server.issuer.url); // -> http://localhost:8080
	});

	afterAll(async () => {
		await server.stop().catch(() => {});
	});

	server.service.on("beforeUserinfo", (userInfoResponse, req) => {
		userInfoResponse.body = {
			email: "oauth2@test.com",
			name: "OAuth2 Test",
			sub: "oauth2",
			picture: "https://test.com/picture.png",
			email_verified: true,
		};
		userInfoResponse.statusCode = 200;
	});

	server.service.on("beforeTokenSigning", (token, req) => {
		token.payload.sub = "oauth2";
		token.payload.email = "sso-user@localhost:8000.com";
		token.payload.email_verified = true;
		token.payload.name = "Test User";
		token.payload.picture = "https://test.com/picture.png";
	});

	async function simulateOAuthFlow(
		authUrl: string,
		headers: Headers,
		fetchImpl?: (...args: any) => any,
	) {
		let location: string | null = null;
		await betterFetch(authUrl, {
			method: "GET",
			redirect: "manual",
			onError(context) {
				location = context.response.headers.get("location");
			},
		});

		if (!location) throw new Error("No redirect location found");
		const newHeaders = new Headers();
		let callbackURL = "";
		await betterFetch(location, {
			method: "GET",
			customFetchImpl: fetchImpl || customFetchImpl,
			headers,
			onError(context) {
				callbackURL = context.response.headers.get("location") || "";
				cookieSetter(newHeaders)(context);
			},
		});

		return { callbackURL, headers: newHeaders };
	}

	it("should register a new SSO provider", async () => {
		const { headers } = await signInWithTestUser();
		const provider = await auth.api.registerSSOProvider({
			body: {
				issuer: server.issuer.url!,
				domain: "localhost.com",
				oidcConfig: {
					clientId: "test",
					clientSecret: "test",
					authorizationEndpoint: `${server.issuer.url}/authorize`,
					tokenEndpoint: `${server.issuer.url}/token`,
					jwksEndpoint: `${server.issuer.url}/jwks`,
					discoveryEndpoint: `${server.issuer.url}/.well-known/openid-configuration`,
					mapping: {
						email: "email",
						emailVerified: "email_verified",
						name: "name",
						image: "picture",
					},
				},
				providerId: "test",
			},
			headers,
		});
		expect(provider).toMatchObject({
			id: expect.any(String),
			issuer: "http://localhost:8080",
			oidcConfig: {
				issuer: "http://localhost:8080",
				clientId: "test",
				clientSecret: "test",
				authorizationEndpoint: "http://localhost:8080/authorize",
				tokenEndpoint: "http://localhost:8080/token",
				jwksEndpoint: "http://localhost:8080/jwks",
				discoveryEndpoint:
					"http://localhost:8080/.well-known/openid-configuration",
				mapping: {
					email: "email",
					emailVerified: "email_verified",
					name: "name",
					image: "picture",
				},
			},
			userId: expect.any(String),
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11434
	 */
	it("should reject registration when the issuer differs from discovery by a trailing slash", async () => {
		const { headers } = await signInWithTestUser();

		await expect(
			auth.api.registerSSOProvider({
				body: {
					issuer: `${server.issuer.url}/`,
					domain: "issuer-mismatch.example.com",
					providerId: "issuer-mismatch",
					oidcConfig: {
						clientId: "test",
						clientSecret: "test",
					},
				},
				headers,
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: {
				code: "issuer_mismatch",
			},
		});
	});

	it("rejects OIDC profile mappings that attempt to replace the subject", async () => {
		const { headers } = await signInWithTestUser();
		const profileMappingWithSubjectOverride = {
			id: "employee_id",
			email: "email",
			name: "name",
		};

		await expect(
			auth.api.registerSSOProvider({
				body: {
					issuer: server.issuer.url!,
					domain: "subject-mapping.example.com",
					providerId: "subject-mapping",
					oidcConfig: {
						clientId: "test",
						clientSecret: "test",
						skipDiscovery: true,
						authorizationEndpoint: `${server.issuer.url}/authorize`,
						tokenEndpoint: `${server.issuer.url}/token`,
						jwksEndpoint: `${server.issuer.url}/jwks`,
						mapping: profileMappingWithSubjectOverride,
					},
				},
				headers,
			}),
		).rejects.toMatchObject({ status: 400 });
	});

	it("should fail to register a new SSO provider with invalid issuer", async () => {
		const { headers } = await signInWithTestUser();

		try {
			await auth.api.registerSSOProvider({
				body: {
					issuer: "invalid",
					domain: "localhost",
					providerId: "test",
					oidcConfig: {
						clientId: "test",
						clientSecret: "test",
					},
				},
				headers,
			});
		} catch (e) {
			expect(e).toMatchObject({
				status: 400,
				body: {
					message: "[body.issuer] Invalid URL",
				},
			});
		}
	});

	it("should not allow creating a provider with duplicate providerId", async () => {
		const { headers } = await signInWithTestUser();

		await auth.api.registerSSOProvider({
			body: {
				issuer: server.issuer.url!,
				domain: "duplicate.com",
				providerId: "duplicate-oidc-provider",
				oidcConfig: {
					clientId: "test",
					clientSecret: "test",
				},
			},
			headers,
		});

		await expect(
			auth.api.registerSSOProvider({
				body: {
					issuer: server.issuer.url!,
					domain: "another-duplicate.com",
					providerId: "duplicate-oidc-provider",
					oidcConfig: {
						clientId: "test2",
						clientSecret: "test2",
					},
				},
				headers,
			}),
		).rejects.toMatchObject({
			status: "UNPROCESSABLE_ENTITY",
			body: {
				message: "SSO provider with this providerId already exists",
			},
		});
	});

	it("should sign in with SSO provider with email matching", async () => {
		const headers = new Headers();
		const res = await authClient.signIn.sso({
			email: "my-email@localhost.com",
			callbackURL: "/dashboard",
			fetchOptions: {
				throw: true,
				onSuccess: cookieSetter(headers),
			},
		});
		expect(res.url).toContain("http://localhost:8080/authorize");
		expect(res.url).toContain(
			"redirect_uri=http%3A%2F%2Flocalhost%3A3000%2Fapi%2Fauth%2Fsso%2Fcallback%2Ftest",
		);
		expect(res.url).toContain("login_hint=my-email%40localhost.com");
		const { callbackURL } = await simulateOAuthFlow(res.url, headers);
		expect(callbackURL).toContain("/dashboard");
	});

	it("should sign in with SSO provider with domain", async () => {
		const headers = new Headers();
		const res = await authClient.signIn.sso({
			email: "my-email@test.com",
			domain: "localhost.com",
			callbackURL: "/dashboard",
			fetchOptions: {
				throw: true,
				onSuccess: cookieSetter(headers),
			},
		});
		expect(res.url).toContain("http://localhost:8080/authorize");
		expect(res.url).toContain(
			"redirect_uri=http%3A%2F%2Flocalhost%3A3000%2Fapi%2Fauth%2Fsso%2Fcallback%2Ftest",
		);
		const { callbackURL } = await simulateOAuthFlow(res.url, headers);
		expect(callbackURL).toContain("/dashboard");
	});

	it("should sign in with SSO provider with providerId", async () => {
		const headers = new Headers();
		const res = await authClient.signIn.sso({
			providerId: "test",
			loginHint: "user@example.com",
			callbackURL: "/dashboard",
			fetchOptions: {
				throw: true,
				onSuccess: cookieSetter(headers),
			},
		});
		expect(res.url).toContain("http://localhost:8080/authorize");
		expect(res.url).toContain(
			"redirect_uri=http%3A%2F%2Flocalhost%3A3000%2Fapi%2Fauth%2Fsso%2Fcallback%2Ftest",
		);
		expect(res.url).toContain("login_hint=user%40example.com");

		const { callbackURL } = await simulateOAuthFlow(res.url, headers);
		expect(callbackURL).toContain("/dashboard");
	});

	it("should redirect with the token endpoint error description when code exchange fails", async () => {
		const { headers } = await signInWithTestUser();
		await auth.api.registerSSOProvider({
			body: {
				issuer: server.issuer.url!,
				domain: "token-error.com",
				providerId: "token-error-provider",
				oidcConfig: {
					clientId: "test",
					clientSecret: "test",
					authorizationEndpoint: `${server.issuer.url}/authorize`,
					tokenEndpoint: `${server.issuer.url}/token`,
					jwksEndpoint: `${server.issuer.url}/jwks`,
					discoveryEndpoint: `${server.issuer.url}/.well-known/openid-configuration`,
				},
			},
			headers,
		});

		const tokenErrorHandler = (tokenEndpointResponse: {
			body: Record<string, unknown>;
			statusCode: number;
		}) => {
			tokenEndpointResponse.body = {
				error: "invalid_client",
				error_description: "client rejected by issuer",
			};
			tokenEndpointResponse.statusCode = 401;
		};
		server.service.once("beforeResponse", tokenErrorHandler);

		const signInHeaders = new Headers();
		const res = await authClient.signIn.sso({
			providerId: "token-error-provider",
			callbackURL: "/dashboard",
			fetchOptions: {
				throw: true,
				onSuccess: cookieSetter(signInHeaders),
			},
		});

		try {
			const { callbackURL } = await simulateOAuthFlow(res.url, signInHeaders);
			const redirectURL = new URL(callbackURL, "http://localhost:3000");
			expect(redirectURL.searchParams.get("error")).toBe("invalid_provider");
			expect(redirectURL.searchParams.get("error_description")).toBe(
				"client rejected by issuer",
			);
		} finally {
			server.service.removeListener("beforeResponse", tokenErrorHandler);
		}
	});

	it("should redirect with an encoded invalid request when callback has no code", async () => {
		const { headers } = await signInWithTestUser();
		await auth.api.registerSSOProvider({
			body: {
				issuer: server.issuer.url!,
				domain: "missing-code.com",
				providerId: "missing-code-provider",
				oidcConfig: {
					clientId: "test",
					clientSecret: "test",
					authorizationEndpoint: `${server.issuer.url}/authorize`,
					tokenEndpoint: `${server.issuer.url}/token`,
					jwksEndpoint: `${server.issuer.url}/jwks`,
					discoveryEndpoint: `${server.issuer.url}/.well-known/openid-configuration`,
				},
			},
			headers,
		});

		const signInHeaders = new Headers();
		const res = await authClient.signIn.sso({
			providerId: "missing-code-provider",
			callbackURL: "/dashboard",
			fetchOptions: {
				throw: true,
				onSuccess: cookieSetter(signInHeaders),
			},
		});

		let callbackLocation: string | null = null;
		await betterFetch(res.url, {
			method: "GET",
			redirect: "manual",
			onError(context) {
				callbackLocation = context.response.headers.get("location");
			},
		});
		if (!callbackLocation) throw new Error("No callback location found");

		const callbackWithoutCode = new URL(callbackLocation);
		callbackWithoutCode.searchParams.delete("code");

		let redirectLocation = "";
		await betterFetch(callbackWithoutCode.toString(), {
			method: "GET",
			customFetchImpl,
			headers: signInHeaders,
			onError(context) {
				redirectLocation = context.response.headers.get("location") || "";
			},
		});

		const redirectURL = new URL(redirectLocation, "http://localhost:3000");
		expect(redirectURL.searchParams.get("error")).toBe("invalid_request");
		expect(redirectURL.searchParams.get("error_description")).toBe(
			"authorization_code_not_found",
		);
	});

	it("should forward additionalParams to the SSO authorization URL", async () => {
		const res = await authClient.signIn.sso({
			providerId: "test",
			callbackURL: "/dashboard",
			additionalParams: { domain_hint: "contoso.com" },
			fetchOptions: { throw: true },
		});
		const url = new URL(res.url);
		expect(url.searchParams.get("domain_hint")).toBe("contoso.com");
	});

	it("should reject SSO additionalParams that collide with reserved OAuth params", async () => {
		const res = await authClient.signIn.sso({
			providerId: "test",
			callbackURL: "/dashboard",
			additionalParams: { redirect_uri: "https://attacker.example/callback" },
		});
		expect(res.error?.status).toBe(400);
	});

	it("should hydrate authorizationEndpoint via discovery when missing from stored config", async () => {
		const { headers } = await signInWithTestUser();

		// Register a provider with skipDiscovery, providing tokenEndpoint +
		// jwksEndpoint but deliberately omitting authorizationEndpoint.
		// This simulates a legacy provider stored without the authorization URL.
		await auth.api.registerSSOProvider({
			body: {
				issuer: server.issuer.url!,
				domain: "no-auth-endpoint.com",
				providerId: "no-auth-endpoint",
				oidcConfig: {
					clientId: "test",
					clientSecret: "test",
					skipDiscovery: true,
					tokenEndpoint: `${server.issuer.url}/token`,
					jwksEndpoint: `${server.issuer.url}/jwks`,
					discoveryEndpoint: `${server.issuer.url}/.well-known/openid-configuration`,
					mapping: {
						email: "email",
						emailVerified: "email_verified",
						name: "name",
						image: "picture",
					},
				},
			},
			headers,
		});

		// Use a unique identity so the callback doesn't collide with the
		// "sso-user@localhost:8000.com" account already linked to "test" provider.
		const originalUserinfoListeners =
			server.service.listeners("beforeUserinfo");
		const originalTokenListeners =
			server.service.listeners("beforeTokenSigning");
		server.service.removeAllListeners("beforeUserinfo");
		server.service.removeAllListeners("beforeTokenSigning");
		server.service.on("beforeUserinfo", (userInfoResponse: any) => {
			userInfoResponse.body = {
				email: "no-auth-endpoint-user@no-auth-endpoint.com",
				name: "No Auth Endpoint User",
				sub: "no-auth-endpoint-user",
				email_verified: true,
			};
			userInfoResponse.statusCode = 200;
		});
		server.service.on("beforeTokenSigning", (token: any) => {
			token.payload.email = "no-auth-endpoint-user@no-auth-endpoint.com";
			token.payload.email_verified = true;
			token.payload.name = "No Auth Endpoint User";
			token.payload.sub = "no-auth-endpoint-user";
		});

		try {
			const signInHeaders = new Headers();
			const res = await authClient.signIn.sso({
				providerId: "no-auth-endpoint",
				callbackURL: "/dashboard",
				fetchOptions: {
					throw: true,
					onSuccess: cookieSetter(signInHeaders),
				},
			});

			// Discovery should have hydrated authorizationEndpoint — no error
			expect(res.url).toContain("http://localhost:8080/authorize");

			const { callbackURL } = await simulateOAuthFlow(res.url, signInHeaders);
			expect(callbackURL).toContain("/dashboard");
		} finally {
			server.service.removeAllListeners("beforeUserinfo");
			server.service.removeAllListeners("beforeTokenSigning");
			for (const listener of originalUserinfoListeners) {
				server.service.on("beforeUserinfo", listener as any);
			}
			for (const listener of originalTokenListeners) {
				server.service.on("beforeTokenSigning", listener as any);
			}
		}
	});

	it("should normalize email to lowercase in OIDC authentication", async () => {
		const { headers } = await signInWithTestUser();

		// Register a new provider for this test
		await auth.api.registerSSOProvider({
			body: {
				providerId: "email-case-oidc-provider",
				issuer: server.issuer.url!,
				domain: "email-case-test.com",
				oidcConfig: {
					clientId: "email-case-test-client",
					clientSecret: "test-client-secret",
					discoveryEndpoint: `${server.issuer.url!}/.well-known/openid-configuration`,
					pkce: false,
				},
			},
			headers,
		});

		// Store original listeners and set up mixed-case email
		const originalUserinfoListeners =
			server.service.listeners("beforeUserinfo");
		const originalTokenListeners =
			server.service.listeners("beforeTokenSigning");

		server.service.removeAllListeners("beforeUserinfo");
		server.service.removeAllListeners("beforeTokenSigning");

		const mixedCaseEmail = "OIDCUser@Example.COM";

		server.service.on("beforeUserinfo", (userInfoResponse) => {
			userInfoResponse.body = {
				email: mixedCaseEmail,
				name: "OIDC Test User",
				sub: "oidc-email-case-test-user",
				picture: "https://test.com/picture.png",
				email_verified: true,
			};
			userInfoResponse.statusCode = 200;
		});

		server.service.on("beforeTokenSigning", (token) => {
			token.payload.email = mixedCaseEmail;
			token.payload.email_verified = true;
			token.payload.name = "OIDC Test User";
			token.payload.sub = "oidc-email-case-test-user";
		});

		try {
			// First sign in - should create user with lowercase email
			const signInHeaders1 = new Headers();
			const res1 = await authClient.signIn.sso({
				email: `user@email-case-test.com`,
				callbackURL: "/dashboard",
				fetchOptions: {
					throw: true,
					onSuccess: cookieSetter(signInHeaders1),
				},
			});

			const { callbackURL: callbackURL1, headers: sessionHeaders1 } =
				await simulateOAuthFlow(res1.url, signInHeaders1);
			expect(callbackURL1).toContain("/dashboard");

			// Get session and verify email is lowercase
			const session1 = await authClient.getSession({
				fetchOptions: {
					headers: sessionHeaders1,
				},
			});

			expect(session1.data?.user.email).toBe("oidcuser@example.com");
			const firstUserId = session1.data?.user.id;
			expect(firstUserId).toBeDefined();

			// Second sign in with same mixed-case email - should find existing user
			const signInHeaders2 = new Headers();
			const res2 = await authClient.signIn.sso({
				email: `user@email-case-test.com`,
				callbackURL: "/dashboard",
				fetchOptions: {
					throw: true,
					onSuccess: cookieSetter(signInHeaders2),
				},
			});

			const { callbackURL: callbackURL2, headers: sessionHeaders2 } =
				await simulateOAuthFlow(res2.url, signInHeaders2);
			expect(callbackURL2).toContain("/dashboard");

			// Verify same user is returned
			const session2 = await authClient.getSession({
				fetchOptions: {
					headers: sessionHeaders2,
				},
			});

			expect(session2.data?.user.id).toBe(firstUserId);
			expect(session2.data?.user.email).toBe("oidcuser@example.com");
		} finally {
			// Restore original listeners
			server.service.removeAllListeners("beforeUserinfo");
			server.service.removeAllListeners("beforeTokenSigning");
			for (const listener of originalUserinfoListeners) {
				server.service.on("beforeUserinfo", listener);
			}
			for (const listener of originalTokenListeners) {
				server.service.on("beforeTokenSigning", listener);
			}
		}
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11630
	 */
	it("reads the email from a mapped array claim in the ID token (Azure AD B2C)", async () => {
		const { headers } = await signInWithTestUser();
		await auth.api.registerSSOProvider({
			body: {
				providerId: "b2c-emails-array",
				issuer: server.issuer.url!,
				domain: "b2c-emails-array.com",
				oidcConfig: {
					clientId: "b2c-emails-array-client",
					clientSecret: "test-client-secret",
					skipDiscovery: true,
					authorizationEndpoint: `${server.issuer.url!}/authorize`,
					tokenEndpoint: `${server.issuer.url!}/token`,
					jwksEndpoint: `${server.issuer.url!}/jwks`,
					pkce: false,
					mapping: { email: "emails" },
				},
			},
			headers,
		});
		const originalTokenListeners =
			server.service.listeners("beforeTokenSigning");
		server.service.removeAllListeners("beforeTokenSigning");
		server.service.on("beforeTokenSigning", (token) => {
			token.payload.sub = "b2c-emails-array-sub";
			token.payload.name = "Jane Doe";
			token.payload.emails = ["", "jane@b2c-emails-array.com"];
		});
		try {
			const signInHeaders = new Headers();
			const res = await authClient.signIn.sso({
				providerId: "b2c-emails-array",
				callbackURL: "/dashboard",
				fetchOptions: { throw: true, onSuccess: cookieSetter(signInHeaders) },
			});
			const { callbackURL, headers: sessionHeaders } = await simulateOAuthFlow(
				res.url,
				signInHeaders,
			);
			expect(callbackURL).toContain("/dashboard");
			const session = await auth.api.getSession({ headers: sessionHeaders });
			expect(session?.user.email).toBe("jane@b2c-emails-array.com");
			expect(session?.user.emailVerified).toBe(false);
		} finally {
			server.service.removeAllListeners("beforeTokenSigning");
			for (const listener of originalTokenListeners) {
				server.service.on("beforeTokenSigning", listener);
			}
		}
	});
});

describe("SSO disable implicit sign in", async () => {
	const { auth, signInWithTestUser, customFetchImpl, cookieSetter } =
		await getTestInstance({
			trustedOrigins: ["http://localhost:8080"],
			plugins: [sso({ disableImplicitSignUp: true }), organization()],
		});

	const authClient = createAuthClient({
		plugins: [ssoClient()],
		baseURL: "http://localhost:3000",
		fetchOptions: {
			customFetchImpl,
		},
	});

	beforeAll(async () => {
		await server.issuer.keys.generate("RS256");
		server.issuer.on;
		await server.start(8080, "localhost");
		console.log("Issuer URL:", server.issuer.url); // -> http://localhost:8080
	});

	afterAll(async () => {
		await server.stop();
	});

	server.service.on("beforeUserinfo", (userInfoResponse, req) => {
		userInfoResponse.body = {
			email: "oauth2@test.com",
			name: "OAuth2 Test",
			sub: "oauth2",
			picture: "https://test.com/picture.png",
			email_verified: true,
		};
		userInfoResponse.statusCode = 200;
	});

	server.service.on("beforeTokenSigning", (token, req) => {
		token.payload.email = "sso-user@localhost:8000.com";
		token.payload.email_verified = true;
		token.payload.name = "Test User";
		token.payload.picture = "https://test.com/picture.png";
	});

	async function simulateOAuthFlow(
		authUrl: string,
		headers: Headers,
		fetchImpl?: (...args: any) => any,
	) {
		let location: string | null = null;
		await betterFetch(authUrl, {
			method: "GET",
			redirect: "manual",
			onError(context) {
				location = context.response.headers.get("location");
			},
		});

		if (!location) throw new Error("No redirect location found");
		const newHeaders = new Headers(headers);
		let callbackURL = "";
		await betterFetch(location, {
			method: "GET",
			customFetchImpl: fetchImpl || customFetchImpl,
			headers,
			onError(context) {
				callbackURL = context.response.headers.get("location") || "";
				cookieSetter(newHeaders)(context);
			},
		});

		return { callbackURL, headers: newHeaders };
	}

	it("should register a new SSO provider", async () => {
		const { headers } = await signInWithTestUser();
		const provider = await auth.api.registerSSOProvider({
			body: {
				issuer: server.issuer.url!,
				domain: "localhost.com",
				oidcConfig: {
					clientId: "test",
					clientSecret: "test",
					authorizationEndpoint: `${server.issuer.url}/authorize`,
					tokenEndpoint: `${server.issuer.url}/token`,
					jwksEndpoint: `${server.issuer.url}/jwks`,
					discoveryEndpoint: `${server.issuer.url}/.well-known/openid-configuration`,
					mapping: {
						email: "email",
						emailVerified: "email_verified",
						name: "name",
						image: "picture",
					},
				},
				providerId: "test",
			},
			headers,
		});
		expect(provider).toMatchObject({
			id: expect.any(String),
			issuer: "http://localhost:8080",
			oidcConfig: {
				issuer: "http://localhost:8080",
				clientId: "test",
				clientSecret: "test",
				authorizationEndpoint: "http://localhost:8080/authorize",
				tokenEndpoint: "http://localhost:8080/token",
				jwksEndpoint: "http://localhost:8080/jwks",
				discoveryEndpoint:
					"http://localhost:8080/.well-known/openid-configuration",
				mapping: {
					email: "email",
					emailVerified: "email_verified",
					name: "name",
					image: "picture",
				},
			},
			userId: expect.any(String),
		});
	});

	it("should not create user with SSO provider when sign ups are disabled", async () => {
		const headers = new Headers();
		const res = await authClient.signIn.sso({
			email: "my-email@localhost.com",
			callbackURL: "/dashboard",
			fetchOptions: {
				throw: true,
				onSuccess: cookieSetter(headers),
			},
		});
		expect(res.url).toContain("http://localhost:8080/authorize");
		expect(res.url).toContain(
			"redirect_uri=http%3A%2F%2Flocalhost%3A3000%2Fapi%2Fauth%2Fsso%2Fcallback%2Ftest",
		);
		const { callbackURL } = await simulateOAuthFlow(res.url, headers);
		expect(callbackURL).not.toContain("error=signup disabled");
		const url = new URL(callbackURL);
		expect(url.pathname).toBe("/api/auth/error");
		expect(url.searchParams.get("error")).toBe("signup disabled");
	});

	it("should create user with SSO provider when sign ups are disabled but sign up is requested", async () => {
		const headers = new Headers();
		const res = await authClient.signIn.sso({
			email: "my-email@localhost.com",
			callbackURL: "/dashboard",
			requestSignUp: true,
			fetchOptions: {
				throw: true,
				onSuccess: cookieSetter(headers),
			},
		});
		expect(res.url).toContain("http://localhost:8080/authorize");
		expect(res.url).toContain(
			"redirect_uri=http%3A%2F%2Flocalhost%3A3000%2Fapi%2Fauth%2Fsso%2Fcallback%2Ftest",
		);
		const { callbackURL } = await simulateOAuthFlow(res.url, headers);
		expect(callbackURL).toContain("/dashboard");
	});
});

describe("provisioning", async (ctx) => {
	const { auth, signInWithTestUser, customFetchImpl, cookieSetter } =
		await getTestInstance({
			trustedOrigins: ["http://localhost:8080"],
			plugins: [sso(), organization()],
		});

	const authClient = createAuthClient({
		plugins: [ssoClient()],
		baseURL: "http://localhost:3000",
		fetchOptions: {
			customFetchImpl,
		},
	});

	beforeAll(async () => {
		await server.issuer.keys.generate("RS256");
		server.issuer.on;
		await server.start(8080, "localhost");
		console.log("Issuer URL:", server.issuer.url); // -> http://localhost:8080
	});

	afterAll(async () => {
		await server.stop();
	});
	async function simulateOAuthFlow(
		authUrl: string,
		headers: Headers,
		fetchImpl?: (...args: any) => any,
	) {
		let location: string | null = null;
		await betterFetch(authUrl, {
			method: "GET",
			redirect: "manual",
			onError(context) {
				location = context.response.headers.get("location");
			},
		});

		if (!location) throw new Error("No redirect location found");

		let callbackURL = "";
		const newHeaders = new Headers();
		await betterFetch(location, {
			method: "GET",
			customFetchImpl: fetchImpl || customFetchImpl,
			headers,
			onError(context) {
				callbackURL = context.response.headers.get("location") || "";
				cookieSetter(newHeaders)(context);
			},
		});

		return callbackURL;
	}

	server.service.on("beforeUserinfo", (userInfoResponse, req) => {
		userInfoResponse.body = {
			email: "test@localhost.com",
			name: "OAuth2 Test",
			sub: "oauth2",
			picture: "https://test.com/picture.png",
			email_verified: true,
		};
		userInfoResponse.statusCode = 200;
	});

	server.service.on("beforeTokenSigning", (token, req) => {
		token.payload.email = "sso-user@localhost:8000.com";
		token.payload.email_verified = true;
		token.payload.name = "Test User";
		token.payload.picture = "https://test.com/picture.png";
	});
	it("should provision user", async () => {
		const { headers } = await signInWithTestUser();
		const organization = await auth.api.createOrganization({
			body: {
				name: "Localhost",
				slug: "localhost",
			},
			headers,
		});
		const provider = await auth.api.registerSSOProvider({
			body: {
				issuer: server.issuer.url!,
				domain: "localhost.com",
				oidcConfig: {
					clientId: "test",
					clientSecret: "test",
					authorizationEndpoint: `${server.issuer.url}/authorize`,
					tokenEndpoint: `${server.issuer.url}/token`,
					jwksEndpoint: `${server.issuer.url}/jwks`,
					discoveryEndpoint: `${server.issuer.url}/.well-known/openid-configuration`,
					mapping: {
						email: "email",
						emailVerified: "email_verified",
						name: "name",
						image: "picture",
					},
				},
				providerId: "test2",
				organizationId: organization?.id,
			},
			headers,
		});
		expect(provider).toMatchObject({
			organizationId: organization?.id,
		});
		const newHeaders = new Headers();
		const res = await authClient.signIn.sso({
			email: "my-email@localhost.com",
			callbackURL: "/dashboard",
			fetchOptions: {
				onSuccess: cookieSetter(newHeaders),
				throw: true,
			},
		});
		expect(res.url).toContain("http://localhost:8080/authorize");
		expect(res.url).toContain(
			"redirect_uri=http%3A%2F%2Flocalhost%3A3000%2Fapi%2Fauth%2Fsso%2Fcallback%2Ftest",
		);

		const callbackURL = await simulateOAuthFlow(res.url, newHeaders);
		expect(callbackURL).toContain("/dashboard");
		const org = await auth.api.getFullOrganization({
			query: {
				organizationId: organization?.id || "",
			},
			headers,
		});
		const member = org?.members.find(
			(m: any) => m.user.email === "test@localhost.com",
		);
		expect(member).toMatchObject({
			role: "member",
			user: {
				id: expect.any(String),
				name: "OAuth2 Test",
				email: "test@localhost.com",
				image: "https://test.com/picture.png",
			},
		});
	});

	it("should sign in with SSO provide with org slug", async () => {
		const res = await auth.api.signInSSO({
			body: {
				organizationSlug: "localhost",
				callbackURL: "/dashboard",
			},
		});

		expect(res.url).toContain("http://localhost:8080/authorize");
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/7857
 */
describe("provisionUser should only be called for new users", async () => {
	const provisionUserFn = vi.fn();
	const validateUserInfoFn = vi.fn();
	const { auth, signInWithTestUser, customFetchImpl, cookieSetter } =
		await getTestInstance({
			trustedOrigins: ["http://localhost:8080"],
			user: {
				validateUserInfo({ source }) {
					if (source.method === "sso-oidc") {
						validateUserInfoFn(source);
					}
				},
			},
			plugins: [
				sso({
					provisionUser: provisionUserFn,
				}),
				organization(),
			],
		});

	const authClient = createAuthClient({
		plugins: [ssoClient()],
		baseURL: "http://localhost:3000",
		fetchOptions: {
			customFetchImpl,
		},
	});

	beforeAll(async () => {
		await server.issuer.keys.generate("RS256");
		server.service.removeAllListeners("beforeUserinfo");
		server.service.removeAllListeners("beforeTokenSigning");
		server.service.on("beforeUserinfo", (userInfoResponse) => {
			userInfoResponse.body = {
				email: "provision-test@localhost.com",
				name: "Provision Test",
				sub: "provision-test-sub",
				picture: "https://test.com/picture.png",
				email_verified: true,
			};
			userInfoResponse.statusCode = 200;
		});
		server.service.on("beforeTokenSigning", (token) => {
			token.payload.sub = "provision-test-sub";
			token.payload.email = "provision-test@localhost.com";
			token.payload.email_verified = true;
			token.payload.name = "Provision Test";
			token.payload.picture = "https://test.com/picture.png";
		});
		await server.start(8080, "localhost");
	});

	afterAll(async () => {
		await server.stop();
	});

	async function simulateOAuthFlow(authUrl: string, headers: Headers) {
		let location: string | null = null;
		await betterFetch(authUrl, {
			method: "GET",
			redirect: "manual",
			onError(context) {
				location = context.response.headers.get("location");
			},
		});

		if (!location) throw new Error("No redirect location found");

		let callbackURL = "";
		const newHeaders = new Headers();
		await betterFetch(location, {
			method: "GET",
			customFetchImpl,
			headers,
			onError(context) {
				callbackURL = context.response.headers.get("location") || "";
				cookieSetter(newHeaders)(context);
			},
		});

		return { callbackURL, headers: newHeaders };
	}

	it("should call provisionUser only on first sign-in (new user), not on subsequent sign-ins", async () => {
		const { headers } = await signInWithTestUser();
		await auth.api.registerSSOProvider({
			body: {
				issuer: server.issuer.url!,
				domain: "localhost.com",
				oidcConfig: {
					clientId: "test",
					clientSecret: "test",
					authorizationEndpoint: `${server.issuer.url}/authorize`,
					tokenEndpoint: `${server.issuer.url}/token`,
					jwksEndpoint: `${server.issuer.url}/jwks`,
					discoveryEndpoint: `${server.issuer.url}/.well-known/openid-configuration`,
					mapping: {
						email: "email",
						emailVerified: "email_verified",
						name: "name",
						image: "picture",
					},
				},
				providerId: "provision-test",
			},
			headers,
		});

		provisionUserFn.mockClear();
		validateUserInfoFn.mockClear();

		// First sign-in: new user -> provisionUser should be called
		const signInHeaders1 = new Headers();
		const res1 = await authClient.signIn.sso({
			email: "user@localhost.com",
			callbackURL: "/dashboard",
			fetchOptions: {
				throw: true,
				onSuccess: cookieSetter(signInHeaders1),
			},
		});
		await simulateOAuthFlow(res1.url, signInHeaders1);
		expect(provisionUserFn).toHaveBeenCalledTimes(1);
		expect(validateUserInfoFn).toHaveBeenCalledTimes(1);
		expect(validateUserInfoFn.mock.calls[0]?.[0]).toMatchObject({
			action: "create-user",
			method: "sso-oidc",
			sso: {
				providerId: "provision-test",
				profile: { sub: "provision-test-sub" },
			},
		});
		expect(validateUserInfoFn.mock.calls[0]?.[0].oauth).toBeUndefined();

		provisionUserFn.mockClear();

		// Second sign-in: existing user -> provisionUser should NOT be called
		const signInHeaders2 = new Headers();
		const res2 = await authClient.signIn.sso({
			email: "user@localhost.com",
			callbackURL: "/dashboard",
			fetchOptions: {
				throw: true,
				onSuccess: cookieSetter(signInHeaders2),
			},
		});
		await simulateOAuthFlow(res2.url, signInHeaders2);
		expect(provisionUserFn).toHaveBeenCalledTimes(0);
		expect(validateUserInfoFn).toHaveBeenCalledTimes(2);
		expect(validateUserInfoFn.mock.calls[1]?.[0]).toMatchObject({
			action: "sign-in",
			method: "sso-oidc",
			sso: {
				providerId: "provision-test",
				profile: { sub: "provision-test-sub" },
			},
		});
		expect(validateUserInfoFn.mock.calls[1]?.[0].oauth).toBeUndefined();
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/8630
 */
describe("provisionUserOnEveryLogin should call provisionUser on every sign-in", async () => {
	const provisionUserFn = vi.fn();
	const { auth, signInWithTestUser, customFetchImpl, cookieSetter } =
		await getTestInstance({
			trustedOrigins: ["http://localhost:8080"],
			plugins: [
				sso({
					provisionUser: provisionUserFn,
					provisionUserOnEveryLogin: true,
				}),
				organization(),
			],
		});

	const authClient = createAuthClient({
		plugins: [ssoClient()],
		baseURL: "http://localhost:3000",
		fetchOptions: {
			customFetchImpl,
		},
	});

	beforeAll(async () => {
		await server.issuer.keys.generate("RS256");
		server.service.removeAllListeners("beforeUserinfo");
		server.service.removeAllListeners("beforeTokenSigning");
		server.service.on("beforeUserinfo", (userInfoResponse) => {
			userInfoResponse.body = {
				email: "provision-every-login@localhost.com",
				name: "Provision Every Login",
				sub: "provision-every-login-sub",
				picture: "https://test.com/picture.png",
				email_verified: true,
			};
			userInfoResponse.statusCode = 200;
		});
		server.service.on("beforeTokenSigning", (token) => {
			token.payload.sub = "provision-every-login-sub";
			token.payload.email = "provision-every-login@localhost.com";
			token.payload.email_verified = true;
			token.payload.name = "Provision Every Login";
			token.payload.picture = "https://test.com/picture.png";
		});
		await server.start(8080, "localhost");
	});

	afterAll(async () => {
		await server.stop();
	});

	async function simulateOAuthFlow(authUrl: string, headers: Headers) {
		let location: string | null = null;
		await betterFetch(authUrl, {
			method: "GET",
			redirect: "manual",
			onError(context) {
				location = context.response.headers.get("location");
			},
		});

		if (!location) throw new Error("No redirect location found");

		let callbackURL = "";
		const newHeaders = new Headers();
		await betterFetch(location, {
			method: "GET",
			customFetchImpl,
			headers,
			onError(context) {
				callbackURL = context.response.headers.get("location") || "";
				cookieSetter(newHeaders)(context);
			},
		});

		return { callbackURL, headers: newHeaders };
	}

	it("should call provisionUser on both first and subsequent sign-ins", async () => {
		const { headers } = await signInWithTestUser();
		await auth.api.registerSSOProvider({
			body: {
				issuer: server.issuer.url!,
				domain: "localhost.com",
				oidcConfig: {
					clientId: "test",
					clientSecret: "test",
					authorizationEndpoint: `${server.issuer.url}/authorize`,
					tokenEndpoint: `${server.issuer.url}/token`,
					jwksEndpoint: `${server.issuer.url}/jwks`,
					discoveryEndpoint: `${server.issuer.url}/.well-known/openid-configuration`,
					mapping: {
						email: "email",
						emailVerified: "email_verified",
						name: "name",
						image: "picture",
					},
				},
				providerId: "provision-every-login-test",
			},
			headers,
		});

		provisionUserFn.mockClear();

		// First sign-in: new user -> provisionUser should be called
		const signInHeaders1 = new Headers();
		const res1 = await authClient.signIn.sso({
			email: "user@localhost.com",
			callbackURL: "/dashboard",
			fetchOptions: {
				throw: true,
				onSuccess: cookieSetter(signInHeaders1),
			},
		});
		await simulateOAuthFlow(res1.url, signInHeaders1);
		expect(provisionUserFn).toHaveBeenCalledTimes(1);

		provisionUserFn.mockClear();

		// Second sign-in: existing user -> provisionUser should still be called
		const signInHeaders2 = new Headers();
		const res2 = await authClient.signIn.sso({
			email: "user@localhost.com",
			callbackURL: "/dashboard",
			fetchOptions: {
				throw: true,
				onSuccess: cookieSetter(signInHeaders2),
			},
		});
		await simulateOAuthFlow(res2.url, signInHeaders2);
		expect(provisionUserFn).toHaveBeenCalledTimes(1);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/7693
 */
describe("SSO shared redirectURI", async () => {
	const { auth, signInWithTestUser, customFetchImpl, cookieSetter } =
		await getTestInstance({
			trustedOrigins: ["http://localhost:8080"],
			plugins: [
				sso({
					redirectURI: "/sso/callback",
				}),
				organization(),
			],
		});

	const authClient = createAuthClient({
		plugins: [ssoClient()],
		baseURL: "http://localhost:3000",
		fetchOptions: {
			customFetchImpl,
		},
	});

	const userinfoHandler = (userInfoResponse: any) => {
		userInfoResponse.body = {
			email: "shared-redirect@test.com",
			name: "Shared Redirect User",
			sub: "shared-redirect-user",
			picture: "https://test.com/shared.png",
			email_verified: true,
		};
		userInfoResponse.statusCode = 200;
	};

	const tokenHandler = (token: any) => {
		token.payload.sub = "shared-redirect-user";
		token.payload.email = "shared-redirect@test.com";
		token.payload.email_verified = true;
		token.payload.name = "Shared Redirect User";
		token.payload.picture = "https://test.com/shared.png";
	};

	beforeAll(async () => {
		await server.issuer.keys.generate("RS256");
		server.service.removeAllListeners("beforeUserinfo");
		server.service.removeAllListeners("beforeTokenSigning");
		server.service.on("beforeUserinfo", userinfoHandler);
		server.service.on("beforeTokenSigning", tokenHandler);
		await server.start(8080, "localhost");
	});

	afterAll(async () => {
		server.service.removeListener("beforeUserinfo", userinfoHandler);
		server.service.removeListener("beforeTokenSigning", tokenHandler);
		await server.stop().catch(() => {});
	});

	async function simulateOAuthFlow(
		authUrl: string,
		headers: Headers,
		fetchImpl?: (...args: any) => any,
	) {
		let location: string | null = null;
		await betterFetch(authUrl, {
			method: "GET",
			redirect: "manual",
			onError(context) {
				location = context.response.headers.get("location");
			},
		});

		if (!location) throw new Error("No redirect location found");
		const newHeaders = new Headers();
		let callbackURL = "";
		await betterFetch(location, {
			method: "GET",
			customFetchImpl: fetchImpl || customFetchImpl,
			headers,
			onError(context) {
				callbackURL = context.response.headers.get("location") || "";
				cookieSetter(newHeaders)(context);
			},
		});

		return { callbackURL, headers: newHeaders };
	}

	it("should return shared redirectURI when registering provider", async () => {
		const { headers } = await signInWithTestUser();
		const provider = await auth.api.registerSSOProvider({
			body: {
				issuer: server.issuer.url!,
				domain: "shared-redirect.com",
				oidcConfig: {
					clientId: "shared-test",
					clientSecret: "shared-test-secret",
					authorizationEndpoint: `${server.issuer.url}/authorize`,
					tokenEndpoint: `${server.issuer.url}/token`,
					jwksEndpoint: `${server.issuer.url}/jwks`,
					discoveryEndpoint: `${server.issuer.url}/.well-known/openid-configuration`,
					mapping: {
						email: "email",
						emailVerified: "email_verified",
						name: "name",
						image: "picture",
					},
				},
				providerId: "shared-test",
			},
			headers,
		});
		// Should use the shared redirect URI, not per-provider
		expect(provider.redirectURI).toBe(
			"http://localhost:3000/api/auth/sso/callback",
		);
		expect(provider.redirectURI).not.toContain("shared-test");
	});

	it("should use shared redirect URI in authorization URL", async () => {
		const headers = new Headers();
		const res = await authClient.signIn.sso({
			email: "user@shared-redirect.com",
			callbackURL: "/dashboard",
			fetchOptions: {
				throw: true,
				onSuccess: cookieSetter(headers),
			},
		});
		expect(res.url).toContain("http://localhost:8080/authorize");
		// Should use shared redirect URI without providerId in path
		expect(res.url).toContain(
			"redirect_uri=http%3A%2F%2Flocalhost%3A3000%2Fapi%2Fauth%2Fsso%2Fcallback",
		);
		// Should NOT contain the per-provider path
		expect(res.url).not.toContain(
			"redirect_uri=http%3A%2F%2Flocalhost%3A3000%2Fapi%2Fauth%2Fsso%2Fcallback%2Fshared-test",
		);
	});

	it("should complete OIDC flow using shared callback endpoint", async () => {
		const headers = new Headers();
		const res = await authClient.signIn.sso({
			email: "user@shared-redirect.com",
			callbackURL: "/dashboard",
			fetchOptions: {
				throw: true,
				onSuccess: cookieSetter(headers),
			},
		});
		const { callbackURL, headers: sessionHeaders } = await simulateOAuthFlow(
			res.url,
			headers,
		);
		expect(callbackURL).toContain("/dashboard");

		// Verify session was created
		const session = await authClient.getSession({
			fetchOptions: {
				headers: sessionHeaders,
			},
		});
		expect(session.data?.user.email).toBe("shared-redirect@test.com");
	});
});

describe("SSO sign-in domain lookup normalization", () => {
	/**
	 * @see https://datatracker.ietf.org/doc/html/rfc1035#section-2.3.3
	 * @see https://datatracker.ietf.org/doc/html/rfc5321#section-2.4
	 */
	it("matches a lowercase stored domain past defaultFindManyLimit when signing in with mixed-case email or padded domain while keeping mixed-case stored domains working", async () => {
		const { auth, client, signInWithTestUser } = await getTestInstance(
			{
				trustedOrigins: ["https://idp.example.com"],
				advanced: {
					database: {
						defaultFindManyLimit: 1,
					},
				},
				plugins: [sso()],
			},
			{
				clientOptions: {
					plugins: [ssoClient()],
				},
			},
		);
		const { headers } = await signInWithTestUser();
		const makeOidcConfig = (id: string) => ({
			clientId: `client-${id}`,
			clientSecret: `secret-${id}`,
			authorizationEndpoint: `https://idp.example.com/${id}/authorize`,
			tokenEndpoint: `https://idp.example.com/${id}/token`,
			jwksEndpoint: `https://idp.example.com/${id}/jwks`,
			discoveryEndpoint: `https://idp.example.com/${id}/.well-known/openid-configuration`,
			skipDiscovery: true,
		});

		await client.sso.register({
			providerId: "other-idp",
			issuer: "https://idp.example.com/other-idp",
			domain: "other.example.com",
			oidcConfig: makeOidcConfig("other-idp"),
			fetchOptions: { headers, throw: true },
		});
		await client.sso.register({
			providerId: "acme-idp",
			issuer: "https://idp.example.com/acme-idp",
			domain: "acme.example.com",
			oidcConfig: makeOidcConfig("acme-idp"),
			fetchOptions: { headers, throw: true },
		});
		await client.sso.register({
			providerId: "mixed-idp",
			issuer: "https://idp.example.com/mixed-idp",
			domain: "MixedCase.Example.com",
			oidcConfig: makeOidcConfig("mixed-idp"),
			fetchOptions: { headers, throw: true },
		});

		// Both target providers are outside the default lookup page.
		const context = await auth.$context;
		const firstPage = await context.adapter.findMany<{ providerId: string }>({
			model: "ssoProvider",
		});
		expect(firstPage.map((p) => p.providerId)).toEqual(["other-idp"]);
		const reads = vi.spyOn(context.adapter, "findMany");
		const singleReads = vi.spyOn(context.adapter, "findOne");

		const emailRes = await client.signIn.sso({
			email: "Alice@Acme.Example.com",
			callbackURL: "/dashboard",
			fetchOptions: { throw: true },
		});
		const providerReads = [...reads.mock.calls, ...singleReads.mock.calls]
			.map(([query]) => query)
			.filter((query) => query.model === "ssoProvider");
		reads.mockRestore();
		singleReads.mockRestore();
		expect(
			providerReads.some((query) =>
				query.where?.some(({ field }) => field === "id"),
			),
		).toBe(true);
		expect(providerReads.every((query) => query.where?.length)).toBe(true);
		expect(emailRes.redirect).toBe(true);
		const emailAuthUrl = new URL(emailRes.url);
		expect(`${emailAuthUrl.origin}${emailAuthUrl.pathname}`).toBe(
			"https://idp.example.com/acme-idp/authorize",
		);
		expect(emailAuthUrl.searchParams.get("login_hint")).toBe(
			"Alice@Acme.Example.com",
		);

		const domainRes = await client.signIn.sso({
			domain: "  Acme.Example.com  ",
			callbackURL: "/dashboard",
			fetchOptions: { throw: true },
		});
		expect(domainRes.redirect).toBe(true);
		const domainAuthUrl = new URL(domainRes.url);
		expect(`${domainAuthUrl.origin}${domainAuthUrl.pathname}`).toBe(
			"https://idp.example.com/acme-idp/authorize",
		);

		const mixedStoredRes = await client.signIn.sso({
			email: "bob@MixedCase.Example.com",
			callbackURL: "/dashboard",
			fetchOptions: { throw: true },
		});
		expect(mixedStoredRes.redirect).toBe(true);
		const mixedStoredAuthUrl = new URL(mixedStoredRes.url);
		expect(`${mixedStoredAuthUrl.origin}${mixedStoredAuthUrl.pathname}`).toBe(
			"https://idp.example.com/mixed-idp/authorize",
		);
	});

	async function setupDomainClaims(
		testWith: "sqlite" | "postgres" | "mongodb" = "sqlite",
	) {
		const { auth, client, signInWithTestUser } = await getTestInstance(
			{
				advanced: {
					database: {
						defaultFindManyLimit: 1,
					},
				},
				plugins: [sso()],
			},
			{
				testWith,
				transaction: testWith === "postgres",
				clientOptions: {
					plugins: [ssoClient()],
				},
			},
		);
		const { headers, user } = await signInWithTestUser();
		const makeOidcConfig = (id: string) => ({
			clientId: `client-${id}`,
			clientSecret: `secret-${id}`,
			authorizationEndpoint: `https://idp.example.com/${id}/authorize`,
			tokenEndpoint: `https://idp.example.com/${id}/token`,
			jwksEndpoint: `https://idp.example.com/${id}/jwks`,
			discoveryEndpoint: `https://idp.example.com/${id}/.well-known/openid-configuration`,
			skipDiscovery: true,
		});

		const providerInput = (providerId: string, domain: string) => ({
			providerId,
			issuer: `https://idp.example.com/${providerId}`,
			domain,
			oidcConfig: makeOidcConfig(providerId),
		});
		const register = (id: string, domain: string) =>
			auth.api.registerSSOProvider({
				body: providerInput(id, domain),
				headers,
			});

		return { auth, client, headers, user, register, providerInput };
	}

	it("selects a sole padded provider for padded, mixed-case, and trimmed domain lookups", async () => {
		const { client, register } = await setupDomainClaims();
		await register("legacy-padded-idp", "  acme.example.com  ");

		const paddedRes = await client.signIn.sso({
			domain: "  acme.example.com  ",
			callbackURL: "/dashboard",
			fetchOptions: { throw: true },
		});
		const paddedAuthUrl = new URL(paddedRes.url);
		expect(`${paddedAuthUrl.origin}${paddedAuthUrl.pathname}`).toBe(
			"https://idp.example.com/legacy-padded-idp/authorize",
		);

		const paddedMixedCaseRes = await client.signIn.sso({
			domain: "  Acme.Example.com  ",
			callbackURL: "/dashboard",
			fetchOptions: { throw: true },
		});
		const paddedMixedCaseUrl = new URL(paddedMixedCaseRes.url);
		expect(`${paddedMixedCaseUrl.origin}${paddedMixedCaseUrl.pathname}`).toBe(
			"https://idp.example.com/legacy-padded-idp/authorize",
		);

		const unpaddedRes = await client.signIn.sso({
			domain: "acme.example.com",
			callbackURL: "/dashboard",
			fetchOptions: { throw: true },
		});
		const unpaddedAuthUrl = new URL(unpaddedRes.url);
		expect(`${unpaddedAuthUrl.origin}${unpaddedAuthUrl.pathname}`).toBe(
			"https://idp.example.com/legacy-padded-idp/authorize",
		);
	});

	it("rejects normalized domain conflicts on registration and update without changing existing providers", async () => {
		const { auth, client, headers, register } = await setupDomainClaims();
		const owner = await register("owner", "  Acme.example.com  ");
		expect(owner).not.toHaveProperty("domainClaimVersion");
		await register("other", "other.example.com");
		const conflictingDomains = "unused.example.com, ACME.example.com";

		await expect(register("new", conflictingDomains)).rejects.toMatchObject({
			status: "CONFLICT",
		});
		await expect(
			auth.api.updateSSOProvider({
				headers,
				body: { providerId: "other", domain: conflictingDomains },
			}),
		).rejects.toMatchObject({ status: "CONFLICT" });

		for (const [domain, providerId] of [
			["acme.example.com", "owner"],
			["other.example.com", "other"],
		] as const) {
			const { url } = await client.signIn.sso({
				domain,
				callbackURL: "/dashboard",
				fetchOptions: { throw: true },
			});
			expect(new URL(url).pathname).toBe(`/${providerId}/authorize`);
		}
		await register("new", "unused.example.com");
	});

	it("preserves established domain routes when providers register or update nested claims", async () => {
		const { auth, client, headers, register } = await setupDomainClaims();
		await register("team", "team.example.com");
		await register("general", "example.com");
		await expect(
			register("nested", "unrelated.test, app.team.example.com"),
		).rejects.toMatchObject({ status: "CONFLICT" });
		await expect(
			auth.api.updateSSOProvider({
				headers,
				body: {
					providerId: "general",
					domain: "example.com, app.team.example.com",
				},
			}),
		).rejects.toMatchObject({ status: "CONFLICT" });
		for (const [domain, expected] of [
			["app.team.example.com", "team"],
			["sales.example.com", "general"],
		] as const) {
			const { url } = await client.signIn.sso({
				domain,
				callbackURL: "/dashboard",
				fetchOptions: { throw: true },
			});
			expect(new URL(url).pathname).toBe(`/${expected}/authorize`);
		}
	});

	it.each(["co.uk", "github.io"])(
		"keeps claims under the shared suffix %s independent",
		async (suffix) => {
			const { client, register } = await setupDomainClaims();
			await register("single", suffix);
			const domain = `tenant.${suffix}`;
			const before = await client.signIn.sso({
				domain,
				callbackURL: "/dashboard",
			});
			expect(before.error?.status).toBe(404);
			await register("tenant", domain);
			const { url } = await client.signIn.sso({
				domain,
				callbackURL: "/dashboard",
				fetchOptions: { throw: true },
			});
			expect(new URL(url).pathname).toBe("/tenant/authorize");
		},
	);

	it("releases domain claims when a provider changes domains or is deleted", async () => {
		const { auth, client, headers, register } = await setupDomainClaims();
		await register("first", "old.example.com, shared.example.com");
		await auth.api.updateSSOProvider({
			headers,
			body: {
				providerId: "first",
				domain: "new.example.com, SHARED.example.com",
			},
		});
		await expect(
			register("second", "shared.example.com"),
		).rejects.toMatchObject({
			status: "CONFLICT",
		});
		await register("second", "old.example.com");
		await auth.api.deleteSSOProvider({
			headers,
			body: { providerId: "first" },
		});
		await register("third", "shared.example.com");
		const { url } = await client.signIn.sso({
			domain: "shared.example.com",
			callbackURL: "/dashboard",
			fetchOptions: { throw: true },
		});
		expect(new URL(url).pathname).toBe("/third/authorize");
	});

	it.each(["sqlite", "postgres", "mongodb"] as const)(
		"allows only one concurrent registration for a normalized domain on %s",
		async (database) => {
			const { client, register } = await setupDomainClaims(database);
			const results = await Promise.allSettled([
				register("first", "  Acme.example.com"),
				register("second", "acme.example.com "),
			]);
			const accepted = results.filter(
				(result) => result.status === "fulfilled",
			);
			expect(accepted).toHaveLength(1);
			expect(results).toContainEqual({
				status: "rejected",
				reason: expect.objectContaining({ status: "CONFLICT" }),
			});
			const { url } = await client.signIn.sso({
				domain: "acme.example.com",
				callbackURL: "/dashboard",
				fetchOptions: { throw: true },
			});
			expect(new URL(url).pathname).toBe(
				`/${accepted[0]!.value.providerId}/authorize`,
			);
		},
	);

	it("requires an explicit provider ID for ambiguous legacy domains after migration", async () => {
		const { auth, client, providerInput, register, user } =
			await setupDomainClaims();
		const { adapter } = await auth.$context;
		for (const [id, domain] of [
			["legacy-padded-idp", "  acme.example.com  "],
			["unpadded-idp", "acme.example.com"],
		] as const) {
			const provider = providerInput(id, domain);
			await adapter.create({
				model: "ssoProvider",
				data: {
					...provider,
					oidcConfig: JSON.stringify(provider.oidcConfig),
					userId: user.id,
				},
			});
		}
		const first = await auth.api.migrateSSODomainClaims({ body: { limit: 1 } });
		expect(first).toMatchObject({ migrated: 1, done: false });
		const partial = await client.signIn.sso({
			domain: "acme.example.com",
			callbackURL: "/dashboard",
		});
		expect(partial.error).toMatchObject({
			status: 503,
			code: "SSO_DOMAIN_CLAIM_MIGRATION_REQUIRED",
		});
		await expect(register("pending", "Acme.example.com")).rejects.toMatchObject(
			{
				status: "SERVICE_UNAVAILABLE",
				body: { code: "SSO_DOMAIN_CLAIM_MIGRATION_REQUIRED" },
			},
		);
		const explicit = await client.signIn.sso({
			providerId: "unpadded-idp",
			callbackURL: "/dashboard",
			fetchOptions: { throw: true },
		});
		expect(new URL(explicit.url).pathname).toBe("/unpadded-idp/authorize");
		const second = await auth.api.migrateSSODomainClaims({
			body: { limit: 1 },
		});
		expect(second.migrated).toBe(1);
		const rerun = await auth.api.migrateSSODomainClaims({ body: { limit: 1 } });
		expect(rerun).toMatchObject({ migrated: 0, done: true });
		await expect(register("new", "Acme.example.com")).rejects.toMatchObject({
			status: "CONFLICT",
		});
		for (const input of [
			{ email: "Alice@acme.example.com" },
			{ domain: "  Acme.Example.com  " },
		]) {
			const result = await client.signIn.sso({
				...input,
				callbackURL: "/dashboard",
			});
			expect(result.error?.status).toBe(404);
			expect(result.error?.message).toBe("No provider found for the issuer");
			expect(result.data).toBeNull();
		}
		for (const providerId of ["legacy-padded-idp", "unpadded-idp"]) {
			const { url } = await client.signIn.sso({
				providerId,
				email: "Alice@Acme.Example.com",
				callbackURL: "/dashboard",
				fetchOptions: { throw: true },
			});
			expect(new URL(url).pathname).toBe(`/${providerId}/authorize`);
		}
	});

	it("prefers a verified trimmed match over an unverified raw padded match when domainVerification is enabled", async () => {
		const { auth, client, signInWithTestUser } = await getTestInstance(
			{
				advanced: {
					database: {
						defaultFindManyLimit: 1,
					},
				},
				plugins: [
					sso({
						domainVerification: {
							enabled: true,
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [ssoClient()],
				},
			},
		);
		const { headers } = await signInWithTestUser();
		const makeOidcConfig = (id: string) => ({
			clientId: `client-${id}`,
			clientSecret: `secret-${id}`,
			authorizationEndpoint: `https://idp.example.com/${id}/authorize`,
			tokenEndpoint: `https://idp.example.com/${id}/token`,
			jwksEndpoint: `https://idp.example.com/${id}/jwks`,
			discoveryEndpoint: `https://idp.example.com/${id}/.well-known/openid-configuration`,
			skipDiscovery: true,
		});

		await client.sso.register({
			providerId: "unverified-padded-idp",
			issuer: "https://idp.example.com/unverified-padded-idp",
			domain: "  verified.example.com  ",
			oidcConfig: makeOidcConfig("unverified-padded-idp"),
			fetchOptions: { headers, throw: true },
		});
		await client.sso.register({
			providerId: "verified-unpadded-idp",
			issuer: "https://idp.example.com/verified-unpadded-idp",
			domain: "verified.example.com",
			oidcConfig: makeOidcConfig("verified-unpadded-idp"),
			fetchOptions: { headers, throw: true },
		});
		const ctx = await auth.$context;
		await ctx.adapter.update({
			model: "ssoProvider",
			where: [{ field: "providerId", value: "verified-unpadded-idp" }],
			update: { domainVerified: true },
		});

		const verifiedTrimmedRes = await client.signIn.sso({
			domain: "  verified.example.com  ",
			callbackURL: "/dashboard",
			fetchOptions: { throw: true },
		});
		const verifiedTrimmedUrl = new URL(verifiedTrimmedRes.url);
		expect(`${verifiedTrimmedUrl.origin}${verifiedTrimmedUrl.pathname}`).toBe(
			"https://idp.example.com/verified-unpadded-idp/authorize",
		);

		await ctx.adapter.update({
			model: "ssoProvider",
			where: [{ field: "providerId", value: "unverified-padded-idp" }],
			update: { domainVerified: true },
		});

		const ambiguous = await client.signIn.sso({
			domain: "  verified.example.com  ",
			callbackURL: "/dashboard",
		});
		expect(ambiguous.error?.status).toBe(404);
		expect(ambiguous.error?.message).toBe("No provider found for the issuer");
	});
});

describe("OIDC SSO with defaultSSO array", async () => {
	const { customFetchImpl, cookieSetter } = await getTestInstance({
		trustedOrigins: ["http://localhost:8080"],
		plugins: [
			sso({
				defaultSSO: [
					{
						domain: "default-oidc.com",
						providerId: "default-oidc-provider",
						oidcConfig: {
							issuer: "http://localhost:8080",
							clientId: "default-client",
							clientSecret: "default-secret",
							pkce: false,
							// No explicit authorizationEndpoint / tokenEndpoint / jwksEndpoint
							// All resolved via OIDC discovery
							discoveryEndpoint:
								"http://localhost:8080/.well-known/openid-configuration",
						},
					},
					{
						domain: "default-oidc-explicit.com",
						providerId: "default-oidc-provider-explicit",
						oidcConfig: {
							issuer: "http://localhost:8080",
							clientId: "explicit-client",
							clientSecret: "explicit-secret",
							pkce: false,
							// All endpoints set explicitly – discovery should be skipped
							authorizationEndpoint: "http://localhost:8080/authorize",
							tokenEndpoint: "http://localhost:8080/token",
							jwksEndpoint: "http://localhost:8080/jwks",
							discoveryEndpoint:
								"http://localhost:8080/.well-known/openid-configuration",
						},
					},
					{
						domain:
							"https://default-oidc-normalized.com/path,default-oidc-secondary.com",
						providerId: "default-oidc-provider-normalized",
						oidcConfig: {
							issuer: "http://localhost:8080",
							clientId: "normalized-client",
							clientSecret: "normalized-secret",
							pkce: false,
							authorizationEndpoint: "http://localhost:8080/authorize",
							tokenEndpoint: "http://localhost:8080/token",
							jwksEndpoint: "http://localhost:8080/jwks",
							discoveryEndpoint:
								"http://localhost:8080/.well-known/openid-configuration",
						},
					},
				],
			}),
			organization(),
		],
	});

	const authClient = createAuthClient({
		plugins: [ssoClient()],
		baseURL: "http://localhost:3000",
		fetchOptions: { customFetchImpl },
	});

	// Shared state set during token signing so the userinfo handler knows which client is active
	let currentEmail = "default-sso-user@default-oidc.com";
	let currentSub = "default-sso-sub";

	const userinfoHandler = (userInfoResponse: any) => {
		userInfoResponse.body = {
			email: currentEmail,
			name: "Default SSO User",
			sub: currentSub,
			picture: "https://test.com/default.png",
			email_verified: true,
		};
		userInfoResponse.statusCode = 200;
	};

	const tokenHandler = (token: any) => {
		const isExplicit = token.payload.aud === "explicit-client";
		const isNormalized = token.payload.aud === "normalized-client";
		currentEmail = isNormalized
			? "default-sso-user@default-oidc-secondary.com"
			: isExplicit
				? "default-sso-user@default-oidc-explicit.com"
				: "default-sso-user@default-oidc.com";
		currentSub = isNormalized
			? "normalized-sso-sub"
			: isExplicit
				? "explicit-sso-sub"
				: "default-sso-sub";
		token.payload.email = currentEmail;
		token.payload.email_verified = true;
		token.payload.name = "Default SSO User";
		token.payload.picture = "https://test.com/default.png";
		token.payload.sub = currentSub;
	};

	beforeAll(async () => {
		await server.issuer.keys.generate("RS256");
		server.service.removeAllListeners("beforeUserinfo");
		server.service.removeAllListeners("beforeTokenSigning");
		server.service.on("beforeUserinfo", userinfoHandler);
		server.service.on("beforeTokenSigning", tokenHandler);
		await server.start(8080, "localhost");
	});

	afterAll(async () => {
		server.service.removeListener("beforeUserinfo", userinfoHandler);
		server.service.removeListener("beforeTokenSigning", tokenHandler);
		await server.stop().catch(() => {});
	});

	async function simulateOAuthFlow(authUrl: string, headers: Headers) {
		let location: string | null = null;
		await betterFetch(authUrl, {
			method: "GET",
			redirect: "manual",
			onError(context) {
				location = context.response.headers.get("location");
			},
		});

		if (!location) throw new Error("No redirect location found");
		const newHeaders = new Headers();
		let callbackURL = "";
		await betterFetch(location, {
			method: "GET",
			customFetchImpl,
			headers,
			onError(context) {
				callbackURL = context.response.headers.get("location") || "";
				cookieSetter(newHeaders)(context);
			},
		});

		return { callbackURL, headers: newHeaders };
	}

	it("should sign in via defaultSSO OIDC using providerId (discovery resolves endpoints)", async () => {
		const headers = new Headers();
		const res = await authClient.signIn.sso({
			providerId: "default-oidc-provider",
			callbackURL: "/dashboard",
			fetchOptions: {
				throw: true,
				onSuccess: cookieSetter(headers),
			},
		});

		// Authorization URL must point to the mock IdP resolved via discovery
		expect(res.url).toContain("http://localhost:8080/authorize");
		expect(res.url).toContain(
			"redirect_uri=http%3A%2F%2Flocalhost%3A3000%2Fapi%2Fauth%2Fsso%2Fcallback%2Fdefault-oidc-provider",
		);

		const { callbackURL, headers: sessionHeaders } = await simulateOAuthFlow(
			res.url,
			headers,
		);
		expect(callbackURL).toContain("/dashboard");

		const session = await authClient.getSession({
			fetchOptions: { headers: sessionHeaders },
		});
		expect(session.data?.user.email).toBe("default-sso-user@default-oidc.com");
	});

	it("should sign in via defaultSSO OIDC using email domain matching", async () => {
		const headers = new Headers();
		const res = await authClient.signIn.sso({
			email: "someone@default-oidc.com",
			callbackURL: "/dashboard",
			fetchOptions: {
				throw: true,
				onSuccess: cookieSetter(headers),
			},
		});

		expect(res.url).toContain("http://localhost:8080/authorize");

		const { callbackURL } = await simulateOAuthFlow(res.url, headers);
		expect(callbackURL).toContain("/dashboard");
	});

	it("should sign in via defaultSSO OIDC using normalized domain matching", async () => {
		const headers = new Headers();
		const res = await authClient.signIn.sso({
			email: "someone@default-oidc-secondary.com",
			callbackURL: "/dashboard",
			fetchOptions: {
				throw: true,
				onSuccess: cookieSetter(headers),
			},
		});

		expect(res.url).toContain("http://localhost:8080/authorize");
		expect(res.url).toContain(
			"redirect_uri=http%3A%2F%2Flocalhost%3A3000%2Fapi%2Fauth%2Fsso%2Fcallback%2Fdefault-oidc-provider-normalized",
		);

		const { callbackURL, headers: sessionHeaders } = await simulateOAuthFlow(
			res.url,
			headers,
		);
		expect(callbackURL).toContain("/dashboard");

		const session = await authClient.getSession({
			fetchOptions: { headers: sessionHeaders },
		});
		expect(session.data?.user.email).toBe(
			"default-sso-user@default-oidc-secondary.com",
		);
	});

	it("should sign in via defaultSSO OIDC with all endpoints explicit (no discovery needed)", async () => {
		const headers = new Headers();
		const res = await authClient.signIn.sso({
			providerId: "default-oidc-provider-explicit",
			callbackURL: "/dashboard",
			fetchOptions: {
				throw: true,
				onSuccess: cookieSetter(headers),
			},
		});

		expect(res.url).toContain("http://localhost:8080/authorize");
		expect(res.url).toContain(
			"redirect_uri=http%3A%2F%2Flocalhost%3A3000%2Fapi%2Fauth%2Fsso%2Fcallback%2Fdefault-oidc-provider-explicit",
		);

		const { callbackURL, headers: sessionHeaders } = await simulateOAuthFlow(
			res.url,
			headers,
		);
		expect(callbackURL).toContain("/dashboard");

		const session = await authClient.getSession({
			fetchOptions: { headers: sessionHeaders },
		});
		expect(session.data?.user.email).toBe(
			"default-sso-user@default-oidc-explicit.com",
		);
	});
});

describe("OIDC SSO with private_key_jwt", async () => {
	let privateJwk: JsonWebKey;
	let publicJwk: JsonWebKey;
	let capturedTokenRequest: Record<string, any> | undefined;

	const resolvePrivateKey = vi.fn<NonNullable<SSOOptions["resolvePrivateKey"]>>(
		async ({ keyId }) => ({
			privateKeyJwk: privateJwk,
			kid: keyId,
			algorithm: "RS256",
		}),
	);

	const { auth, signInWithTestUser, customFetchImpl, cookieSetter } =
		await getTestInstance({
			trustedOrigins: ["http://localhost:8080"],
			plugins: [
				sso({
					resolvePrivateKey,
				}),
				organization(),
			],
		});

	const authClient = createAuthClient({
		plugins: [ssoClient()],
		baseURL: "http://localhost:3000",
		fetchOptions: { customFetchImpl },
	});

	const userinfoHandler = (userInfoResponse: any) => {
		userInfoResponse.body = {
			email: "jwt-auth-user@private-key-jwt.com",
			name: "Private Key JWT User",
			sub: "private-key-jwt-sub",
			picture: "https://test.com/private-key-jwt.png",
			email_verified: true,
		};
		userInfoResponse.statusCode = 200;
	};

	const tokenHandler = (token: any) => {
		token.payload.email = "jwt-auth-user@private-key-jwt.com";
		token.payload.email_verified = true;
		token.payload.name = "Private Key JWT User";
		token.payload.picture = "https://test.com/private-key-jwt.png";
		token.payload.sub = "private-key-jwt-sub";
	};

	const responseHandler = (_tokenEndpointResponse: any, req: any) => {
		capturedTokenRequest = { ...(req.body ?? {}) };
	};

	beforeAll(async () => {
		const { privateKey, publicKey } = await generateKeyPair("RS256", {
			extractable: true,
		});
		privateJwk = await exportJWK(privateKey);
		publicJwk = await exportJWK(publicKey);

		server.service.removeAllListeners("beforeUserinfo");
		server.service.removeAllListeners("beforeTokenSigning");
		server.service.removeAllListeners("beforeResponse");
		server.service.on("beforeUserinfo", userinfoHandler);
		server.service.on("beforeTokenSigning", tokenHandler);
		server.service.on("beforeResponse", responseHandler);
		await server.issuer.keys.generate("RS256");
		await server.start(8080, "localhost");

		const { headers } = await signInWithTestUser();
		await auth.api.registerSSOProvider({
			headers,
			body: {
				issuer: server.issuer.url!,
				domain: "private-key-jwt.com",
				providerId: "private-key-jwt-provider",
				oidcConfig: {
					clientId: "private-key-jwt-client",
					authorizationEndpoint: `${server.issuer.url}/authorize`,
					tokenEndpoint: `${server.issuer.url}/token`,
					jwksEndpoint: `${server.issuer.url}/jwks`,
					discoveryEndpoint: `${server.issuer.url}/.well-known/openid-configuration`,
					tokenEndpointAuthentication: "private_key_jwt",
					privateKeyId: "private-key-jwt-key",
					privateKeyAlgorithm: "RS256",
					mapping: {
						email: "email",
						emailVerified: "email_verified",
						name: "name",
						image: "picture",
					},
				},
			},
		});
	});

	afterAll(async () => {
		server.service.removeListener("beforeUserinfo", userinfoHandler);
		server.service.removeListener("beforeTokenSigning", tokenHandler);
		server.service.removeListener("beforeResponse", responseHandler);
		await server.stop().catch(() => {});
	});

	async function simulateOAuthFlow(authUrl: string, headers: Headers) {
		let location: string | null = null;
		await betterFetch(authUrl, {
			method: "GET",
			redirect: "manual",
			onError(context) {
				location = context.response.headers.get("location");
			},
		});

		if (!location) throw new Error("No redirect location found");
		const newHeaders = new Headers();
		let callbackURL = "";
		await betterFetch(location, {
			method: "GET",
			customFetchImpl,
			headers,
			onError(context) {
				callbackURL = context.response.headers.get("location") || "";
				cookieSetter(newHeaders)(context);
			},
		});

		return { callbackURL, headers: newHeaders };
	}

	it("should sign in using private_key_jwt and resolvePrivateKey", async () => {
		capturedTokenRequest = undefined;
		resolvePrivateKey.mockClear();

		const signInHeaders = new Headers();
		const res = await authClient.signIn.sso({
			providerId: "private-key-jwt-provider",
			callbackURL: "/dashboard",
			fetchOptions: {
				throw: true,
				onSuccess: cookieSetter(signInHeaders),
			},
		});

		expect(res.url).toContain("http://localhost:8080/authorize");

		const { callbackURL, headers: sessionHeaders } = await simulateOAuthFlow(
			res.url,
			signInHeaders,
		);
		expect(callbackURL).toContain("/dashboard");

		expect(resolvePrivateKey).toHaveBeenCalledWith({
			providerId: "private-key-jwt-provider",
			keyId: "private-key-jwt-key",
			issuer: server.issuer.url!,
		});
		expect(capturedTokenRequest).toBeDefined();
		const tokenReq = capturedTokenRequest! as unknown as Record<
			string,
			unknown
		>;
		expect(tokenReq.client_assertion).toBeDefined();
		expect(tokenReq.client_assertion_type).toBe(
			"urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
		);
		expect(tokenReq.client_id).toBe("private-key-jwt-client");
		expect(tokenReq.client_secret).toBeUndefined();
		expect(decodeProtectedHeader(tokenReq.client_assertion as string)).toEqual({
			alg: "RS256",
			typ: "JWT",
			kid: "private-key-jwt-key",
		});

		const jwks = createLocalJWKSet({
			keys: [
				{
					...publicJwk,
					kid: "private-key-jwt-key",
					alg: "RS256",
					use: "sig",
				},
			],
		});
		const { payload } = await jwtVerify(
			tokenReq.client_assertion as string,
			jwks,
			{
				algorithms: ["RS256"],
				audience: `${server.issuer.url}/token`,
			},
		);
		expect(payload.iss).toBe("private-key-jwt-client");
		expect(payload.sub).toBe("private-key-jwt-client");

		const session = await authClient.getSession({
			fetchOptions: { headers: sessionHeaders },
		});
		expect(session.data?.user.email).toBe("jwt-auth-user@private-key-jwt.com");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/12141
	 */
	describe("custom clientAssertion from resolvePrivateKey", () => {
		it("should send the client assertion returned by resolvePrivateKey", async () => {
			capturedTokenRequest = undefined;
			const clientAssertion = vi.fn<ClientAssertionGetter>(
				async ({ clientId, tokenEndpoint }) => {
					const now = Math.floor(Date.now() / 1000);
					return new SignJWT({})
						.setProtectedHeader({
							alg: "RS256",
							typ: "JWT",
							"x5t#S256": "thumbprint",
						})
						.setIssuer(clientId)
						.setSubject(clientId)
						.setAudience(tokenEndpoint)
						.setIssuedAt(now)
						.setExpirationTime(now + 120)
						.setJti(crypto.randomUUID())
						.sign(await importJWK(privateJwk, "RS256"));
				},
			);
			resolvePrivateKey.mockResolvedValueOnce({ clientAssertion });

			const signInHeaders = new Headers();
			const res = await authClient.signIn.sso({
				providerId: "private-key-jwt-provider",
				callbackURL: "/dashboard",
				fetchOptions: {
					throw: true,
					onSuccess: cookieSetter(signInHeaders),
				},
			});
			const { callbackURL, headers: sessionHeaders } = await simulateOAuthFlow(
				res.url,
				signInHeaders,
			);

			expect(callbackURL).toContain("/dashboard");
			expect(
				new URL(callbackURL, "http://localhost:3000").searchParams.get("error"),
			).toBeNull();
			expect(clientAssertion).toHaveBeenCalledWith({
				clientId: "private-key-jwt-client",
				tokenEndpoint: `${server.issuer.url}/token`,
				grantType: "authorization_code",
			});
			const tokenReq = capturedTokenRequest! as unknown as Record<
				string,
				unknown
			>;
			expect(tokenReq.client_assertion).toBe(
				await clientAssertion.mock.results[0]!.value,
			);
			expect(tokenReq.client_assertion_type).toBe(
				"urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
			);
			expect(tokenReq.client_secret).toBeUndefined();
			expect(
				decodeProtectedHeader(tokenReq.client_assertion as string),
			).toEqual({
				alg: "RS256",
				typ: "JWT",
				"x5t#S256": "thumbprint",
			});

			const session = await authClient.getSession({
				fetchOptions: { headers: sessionHeaders },
			});
			expect(session.data?.user.email).toBe(
				"jwt-auth-user@private-key-jwt.com",
			);
		});

		it("should fail sign-in when resolvePrivateKey returns both clientAssertion and key material", async () => {
			capturedTokenRequest = undefined;
			const clientAssertion = vi.fn<ClientAssertionGetter>(
				async () => "unused",
			);
			resolvePrivateKey.mockResolvedValueOnce(
				// @ts-expect-error clientAssertion and key material are mutually exclusive
				{ clientAssertion, privateKeyJwk: privateJwk },
			);

			const signInHeaders = new Headers();
			const res = await authClient.signIn.sso({
				providerId: "private-key-jwt-provider",
				callbackURL: "/dashboard",
				fetchOptions: {
					throw: true,
					onSuccess: cookieSetter(signInHeaders),
				},
			});
			const { callbackURL } = await simulateOAuthFlow(res.url, signInHeaders);

			const errorParams = new URL(callbackURL, "http://localhost:3000")
				.searchParams;
			expect(errorParams.get("error")).toBe("invalid_provider");
			expect(errorParams.get("error_description")).toBe(
				"client_assertion_with_private_key",
			);
			expect(clientAssertion).not.toHaveBeenCalled();
			expect(capturedTokenRequest).toBeUndefined();
		});

		it("should redirect with client_assertion_failed without leaking signer error details when clientAssertion throws", async () => {
			capturedTokenRequest = undefined;
			const clientAssertion = vi.fn<ClientAssertionGetter>(async () => {
				throw new Error(
					"KMS AccessDenied: arn:aws:kms:us-east-1:123456789012:key/secret",
				);
			});
			resolvePrivateKey.mockResolvedValueOnce({ clientAssertion });

			const signInHeaders = new Headers();
			const res = await authClient.signIn.sso({
				providerId: "private-key-jwt-provider",
				callbackURL: "/dashboard",
				fetchOptions: {
					throw: true,
					onSuccess: cookieSetter(signInHeaders),
				},
			});
			const { callbackURL } = await simulateOAuthFlow(res.url, signInHeaders);

			const errorParams = new URL(callbackURL, "http://localhost:3000")
				.searchParams;
			expect(errorParams.get("error")).toBe("invalid_provider");
			expect(errorParams.get("error_description")).toBe(
				"client_assertion_failed",
			);
			expect(callbackURL).not.toContain("AccessDenied");
			expect(callbackURL).not.toContain("arn:aws:kms");
			expect(clientAssertion).toHaveBeenCalledTimes(1);
			expect(capturedTokenRequest).toBeUndefined();
		});
	});

	it("should redirect with no_private_key_available when resolvePrivateKey returns no key material", async () => {
		resolvePrivateKey.mockResolvedValueOnce(
			{} as Awaited<ReturnType<typeof resolvePrivateKey>>,
		);

		const signInHeaders = new Headers();
		const res = await authClient.signIn.sso({
			providerId: "private-key-jwt-provider",
			callbackURL: "/dashboard",
			fetchOptions: {
				throw: true,
				onSuccess: cookieSetter(signInHeaders),
			},
		});

		const { callbackURL } = await simulateOAuthFlow(res.url, signInHeaders);
		expect(callbackURL).toContain("error_description=no_private_key_available");
	});

	/**
	 * @see https://www.rfc-editor.org/rfc/rfc9964
	 */
	it.skipIf(!mlDsaSupported)(
		"should sign the client assertion with an ML-DSA privateKeyAlgorithm",
		async () => {
			const { privateKey, publicKey } = await generateKeyPair("ML-DSA-65", {
				extractable: true,
			});
			const privateKeyPem = await exportPKCS8(privateKey);
			const { headers } = await signInWithTestUser();
			await auth.api.registerSSOProvider({
				headers,
				body: {
					issuer: server.issuer.url!,
					domain: "ml-dsa-jwt.example.org",
					providerId: "private-key-jwt-ml-dsa-provider",
					oidcConfig: {
						clientId: "private-key-jwt-ml-dsa-client",
						authorizationEndpoint: `${server.issuer.url}/authorize`,
						tokenEndpoint: `${server.issuer.url}/token`,
						jwksEndpoint: `${server.issuer.url}/jwks`,
						discoveryEndpoint: `${server.issuer.url}/.well-known/openid-configuration`,
						tokenEndpointAuthentication: "private_key_jwt",
						privateKeyId: "ml-dsa-key",
						privateKeyAlgorithm: "ML-DSA-65",
						mapping: {
							email: "email",
							emailVerified: "email_verified",
							name: "name",
						},
					},
				},
			});
			resolvePrivateKey.mockResolvedValueOnce({ privateKeyPem });
			capturedTokenRequest = undefined;

			const signInHeaders = new Headers();
			const res = await authClient.signIn.sso({
				providerId: "private-key-jwt-ml-dsa-provider",
				callbackURL: "/dashboard",
				fetchOptions: {
					throw: true,
					onSuccess: cookieSetter(signInHeaders),
				},
			});
			await simulateOAuthFlow(res.url, signInHeaders);

			const tokenReq = capturedTokenRequest! as unknown as Record<
				string,
				unknown
			>;
			const assertion = tokenReq.client_assertion as string;
			expect(decodeProtectedHeader(assertion)).toMatchObject({
				alg: "ML-DSA-65",
				kid: "ml-dsa-key",
			});
			const { payload } = await jwtVerify(assertion, publicKey, {
				algorithms: ["ML-DSA-65"],
				audience: `${server.issuer.url}/token`,
			});
			expect(payload.iss).toBe("private-key-jwt-ml-dsa-client");
		},
	);
});

/**
 * @see https://github.com/better-auth/better-auth/issues/8269
 */
describe("SSO OIDC UserInfo endpoint sub claim mapping", async () => {
	const { auth, signInWithTestUser, customFetchImpl, cookieSetter } =
		await getTestInstance({
			trustedOrigins: ["http://localhost:8080"],
			plugins: [sso(), organization()],
		});

	const authClient = createAuthClient({
		plugins: [ssoClient()],
		baseURL: "http://localhost:3000",
		fetchOptions: { customFetchImpl },
	});

	const userinfoHandler = (userInfoResponse: any) => {
		userInfoResponse.body = {
			sub: "userinfo-only-sub-id",
			email: "userinfo-only@test.com",
			name: "UserInfo Only User",
			picture: "https://test.com/picture.png",
			email_verified: true,
		};
		userInfoResponse.statusCode = 200;
	};

	// Strip the id_token from the token endpoint response to simulate providers
	// that do not include user claims in the ID token (or return no ID token).
	const beforeResponseHandler = (tokenEndpointResponse: any) => {
		tokenEndpointResponse.body.id_token = undefined;
	};

	const tokenHandler = (token: any) => {
		// Intentionally leave the token payload minimal — no email claim —
		// so that the UserInfo endpoint path is exercised.
	};

	beforeAll(async () => {
		await server.issuer.keys.generate("RS256");
		server.service.removeAllListeners("beforeUserinfo");
		server.service.removeAllListeners("beforeTokenSigning");
		server.service.removeAllListeners("beforeResponse");
		server.service.on("beforeUserinfo", userinfoHandler);
		server.service.on("beforeTokenSigning", tokenHandler);
		server.service.on("beforeResponse", beforeResponseHandler);
		await server.start(8080, "localhost");
	});

	afterAll(async () => {
		server.service.removeListener("beforeUserinfo", userinfoHandler);
		server.service.removeListener("beforeTokenSigning", tokenHandler);
		server.service.removeListener("beforeResponse", beforeResponseHandler);
		await server.stop().catch(() => {});
	});

	async function simulateOAuthFlow(authUrl: string, headers: Headers) {
		let location: string | null = null;
		await betterFetch(authUrl, {
			method: "GET",
			redirect: "manual",
			onError(context) {
				location = context.response.headers.get("location");
			},
		});

		if (!location) throw new Error("No redirect location found");
		const newHeaders = new Headers();
		let callbackURL = "";
		await betterFetch(location, {
			method: "GET",
			customFetchImpl,
			headers,
			onError(context) {
				callbackURL = context.response.headers.get("location") || "";
				cookieSetter(newHeaders)(context);
			},
		});

		return { callbackURL, headers: newHeaders };
	}

	it("should sign in successfully using sub claim from UserInfo endpoint when no ID token is returned", async () => {
		const { headers } = await signInWithTestUser();
		await auth.api.registerSSOProvider({
			body: {
				issuer: server.issuer.url!,
				domain: "test.com",
				providerId: "userinfo-sub-test",
				oidcConfig: {
					clientId: "test",
					clientSecret: "test",
					authorizationEndpoint: `${server.issuer.url}/authorize`,
					tokenEndpoint: `${server.issuer.url}/token`,
					jwksEndpoint: `${server.issuer.url}/jwks`,
					userInfoEndpoint: `${server.issuer.url}/userinfo`,
					discoveryEndpoint: `${server.issuer.url}/.well-known/openid-configuration`,
				},
			},
			headers,
		});

		const signInHeaders = new Headers();
		const res = await authClient.signIn.sso({
			email: "user@test.com",
			callbackURL: "/dashboard",
			fetchOptions: {
				throw: true,
				onSuccess: cookieSetter(signInHeaders),
			},
		});

		const { callbackURL, headers: sessionHeaders } = await simulateOAuthFlow(
			res.url,
			signInHeaders,
		);

		// Should redirect to dashboard, not an error page
		expect(callbackURL).toContain("/dashboard");
		expect(callbackURL).not.toContain("error=invalid_provider");
		expect(callbackURL).not.toContain("missing_user_info");

		// Verify the session was created with the correct email from UserInfo
		const session = await authClient.getSession({
			fetchOptions: { headers: sessionHeaders },
		});
		expect(session.data?.user.email).toBe("userinfo-only@test.com");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/security/advisories/GHSA-5rr4-8452-hf4v
	 */
	describe("skipDiscovery SSRF protection (registerSSOProvider)", () => {
		it("should reject registration when tokenEndpoint points to a non-publicly-routable host", async () => {
			const { headers } = await signInWithTestUser();

			await expect(
				auth.api.registerSSOProvider({
					body: {
						issuer: server.issuer.url!,
						domain: "ssrf-token.com",
						providerId: "ssrf-token-endpoint",
						oidcConfig: {
							clientId: "test",
							clientSecret: "test",
							skipDiscovery: true,
							authorizationEndpoint: `${server.issuer.url}/authorize`,
							tokenEndpoint: "http://169.254.169.254/latest/meta-data/",
							jwksEndpoint: `${server.issuer.url}/jwks`,
						},
					},
					headers,
				}),
			).rejects.toMatchObject({
				status: "BAD_REQUEST",
				body: {
					code: "discovery_private_host",
				},
			});
		});

		it("should reject registration when userInfoEndpoint points to a cloud metadata host", async () => {
			const { headers } = await signInWithTestUser();

			await expect(
				auth.api.registerSSOProvider({
					body: {
						issuer: server.issuer.url!,
						domain: "ssrf-userinfo.com",
						providerId: "ssrf-userinfo-endpoint",
						oidcConfig: {
							clientId: "test",
							clientSecret: "test",
							skipDiscovery: true,
							authorizationEndpoint: `${server.issuer.url}/authorize`,
							tokenEndpoint: `${server.issuer.url}/token`,
							jwksEndpoint: `${server.issuer.url}/jwks`,
							userInfoEndpoint:
								"http://169.254.169.254/latest/meta-data/iam/security-credentials/",
						},
					},
					headers,
				}),
			).rejects.toMatchObject({
				status: "BAD_REQUEST",
				body: {
					code: "discovery_private_host",
				},
			});
		});

		it("should reject registration when jwksEndpoint points to a loopback port not in trustedOrigins", async () => {
			const { headers } = await signInWithTestUser();

			await expect(
				auth.api.registerSSOProvider({
					body: {
						issuer: server.issuer.url!,
						domain: "ssrf-jwks.com",
						providerId: "ssrf-jwks-endpoint",
						oidcConfig: {
							clientId: "test",
							clientSecret: "test",
							skipDiscovery: true,
							authorizationEndpoint: `${server.issuer.url}/authorize`,
							tokenEndpoint: `${server.issuer.url}/token`,
							jwksEndpoint: "http://localhost:6379/",
						},
					},
					headers,
				}),
			).rejects.toMatchObject({
				status: "BAD_REQUEST",
				body: {
					code: "discovery_private_host",
				},
			});
		});

		it("should reject registration when an endpoint is not a valid URL", async () => {
			const { headers } = await signInWithTestUser();

			await expect(
				auth.api.registerSSOProvider({
					body: {
						issuer: server.issuer.url!,
						domain: "ssrf-invalid.com",
						providerId: "ssrf-invalid-url",
						oidcConfig: {
							clientId: "test",
							clientSecret: "test",
							skipDiscovery: true,
							authorizationEndpoint: `${server.issuer.url}/authorize`,
							tokenEndpoint: "not-a-url",
							jwksEndpoint: `${server.issuer.url}/jwks`,
						},
					},
					headers,
				}),
			).rejects.toMatchObject({
				body: {
					code: "VALIDATION_ERROR",
				},
			});
		});

		it("should reject registration when an endpoint uses a non-http(s) protocol", async () => {
			const { headers } = await signInWithTestUser();

			await expect(
				auth.api.registerSSOProvider({
					body: {
						issuer: server.issuer.url!,
						domain: "ssrf-protocol.com",
						providerId: "ssrf-bad-protocol",
						oidcConfig: {
							clientId: "test",
							clientSecret: "test",
							skipDiscovery: true,
							authorizationEndpoint: `${server.issuer.url}/authorize`,
							tokenEndpoint: "file:///etc/passwd",
							jwksEndpoint: `${server.issuer.url}/jwks`,
						},
					},
					headers,
				}),
			).rejects.toMatchObject({
				status: "BAD_REQUEST",
				body: {
					code: "discovery_invalid_url",
				},
			});
		});

		it("should accept registration when endpoints match a trustedOrigins entry", async () => {
			const { headers } = await signInWithTestUser();

			const provider = await auth.api.registerSSOProvider({
				body: {
					issuer: server.issuer.url!,
					domain: "ssrf-trusted.com",
					providerId: "ssrf-trusted-endpoints",
					oidcConfig: {
						clientId: "test",
						clientSecret: "test",
						skipDiscovery: true,
						authorizationEndpoint: `${server.issuer.url}/authorize`,
						tokenEndpoint: `${server.issuer.url}/token`,
						jwksEndpoint: `${server.issuer.url}/jwks`,
						userInfoEndpoint: `${server.issuer.url}/userinfo`,
					},
				},
				headers,
			});

			expect(provider.providerId).toBe("ssrf-trusted-endpoints");
		});

		it("should reject registration when oidcConfig endpoints point to a private host even without skipDiscovery", async () => {
			const { headers } = await signInWithTestUser();

			await expect(
				auth.api.registerSSOProvider({
					body: {
						issuer: server.issuer.url!,
						domain: "ssrf-override.com",
						providerId: "ssrf-override-endpoint",
						oidcConfig: {
							clientId: "test",
							clientSecret: "test",
							tokenEndpoint: "http://169.254.169.254/token",
						},
					},
					headers,
				}),
			).rejects.toMatchObject({
				status: "BAD_REQUEST",
				body: {
					code: "discovery_private_host",
				},
			});
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/security/advisories/GHSA-5rr4-8452-hf4v
	 */
	describe("OIDC endpoint SSRF protection (updateSSOProvider)", () => {
		it("should reject update when oidcConfig contains a link-local endpoint", async () => {
			const { headers } = await signInWithTestUser();

			const provider = await auth.api.registerSSOProvider({
				body: {
					issuer: server.issuer.url!,
					domain: "ssrf-update-target.com",
					providerId: "ssrf-update-target",
					oidcConfig: {
						clientId: "test",
						clientSecret: "test",
						skipDiscovery: true,
						authorizationEndpoint: `${server.issuer.url}/authorize`,
						tokenEndpoint: `${server.issuer.url}/token`,
						jwksEndpoint: `${server.issuer.url}/jwks`,
					},
				},
				headers,
			});

			await expect(
				auth.api.updateSSOProvider({
					body: {
						providerId: provider.providerId,
						oidcConfig: {
							userInfoEndpoint:
								"http://169.254.169.254/latest/meta-data/iam/security-credentials/",
						},
					},
					headers,
				}),
			).rejects.toMatchObject({
				status: "BAD_REQUEST",
				body: {
					code: "discovery_private_host",
				},
			});
		});

		it("should reject update when oidcConfig contains an invalid URL", async () => {
			const { headers } = await signInWithTestUser();

			const provider = await auth.api.registerSSOProvider({
				body: {
					issuer: server.issuer.url!,
					domain: "ssrf-update-invalid.com",
					providerId: "ssrf-update-invalid",
					oidcConfig: {
						clientId: "test",
						clientSecret: "test",
						skipDiscovery: true,
						authorizationEndpoint: `${server.issuer.url}/authorize`,
						tokenEndpoint: `${server.issuer.url}/token`,
						jwksEndpoint: `${server.issuer.url}/jwks`,
					},
				},
				headers,
			});

			await expect(
				auth.api.updateSSOProvider({
					body: {
						providerId: provider.providerId,
						oidcConfig: {
							tokenEndpoint: "not-a-url",
						},
					},
					headers,
				}),
			).rejects.toMatchObject({
				body: {
					code: "VALIDATION_ERROR",
				},
			});
		});

		it("should accept update when oidcConfig endpoints are trusted", async () => {
			const { headers } = await signInWithTestUser();

			const provider = await auth.api.registerSSOProvider({
				body: {
					issuer: server.issuer.url!,
					domain: "ssrf-update-trusted.com",
					providerId: "ssrf-update-trusted",
					oidcConfig: {
						clientId: "test",
						clientSecret: "test",
						skipDiscovery: true,
						authorizationEndpoint: `${server.issuer.url}/authorize`,
						tokenEndpoint: `${server.issuer.url}/token`,
						jwksEndpoint: `${server.issuer.url}/jwks`,
					},
				},
				headers,
			});

			const updated = await auth.api.updateSSOProvider({
				body: {
					providerId: provider.providerId,
					oidcConfig: {
						userInfoEndpoint: `${server.issuer.url}/userinfo`,
					},
				},
				headers,
			});

			expect(updated.providerId).toBe("ssrf-update-trusted");
		});
	});
});

describe("SSO OIDC hook rejection redirect", async () => {
	const hookServer = new OAuth2Server();

	beforeAll(async () => {
		await hookServer.issuer.keys.generate("RS256");
		await hookServer.start(8090, "localhost");
	});

	afterAll(async () => {
		await hookServer.stop().catch(() => {});
	});

	hookServer.service.on("beforeUserinfo", (userInfoResponse) => {
		userInfoResponse.body = {
			email: "rejected@test.com",
			name: "Rejected User",
			sub: "rejected-sub",
			email_verified: true,
		};
		userInfoResponse.statusCode = 200;
	});

	hookServer.service.on("beforeTokenSigning", (token) => {
		token.payload.sub = "rejected-sub";
		token.payload.email = "rejected@test.com";
		token.payload.email_verified = true;
	});

	const { auth, signInWithTestUser, customFetchImpl, cookieSetter } =
		await getTestInstance({
			trustedOrigins: ["http://localhost:8090", "https://frontend.example.com"],
			plugins: [sso()],
			databaseHooks: {
				session: {
					create: {
						before: async (session, ctx) => {
							if (!ctx) return;
							const user = await ctx.context.internalAdapter.findUserById(
								session.userId,
							);
							if (user?.email === "rejected@test.com") {
								throw APIError.from("FORBIDDEN", {
									code: "HOOK_REJECTED",
									message: "SSO hook rejected this user",
								});
							}
						},
					},
				},
			},
		});

	const authClient = createAuthClient({
		plugins: [ssoClient()],
		baseURL: "http://localhost:3000",
		fetchOptions: { customFetchImpl },
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10022
	 */
	it("should preserve the errorCallbackURL query and fragment when a session hook throws", async () => {
		const { headers: adminHeaders } = await signInWithTestUser();
		await auth.api.registerSSOProvider({
			body: {
				issuer: hookServer.issuer.url!,
				domain: "hook-reject.com",
				providerId: "hook-reject",
				oidcConfig: {
					clientId: "test",
					clientSecret: "test",
					authorizationEndpoint: `${hookServer.issuer.url}/authorize`,
					tokenEndpoint: `${hookServer.issuer.url}/token`,
					jwksEndpoint: `${hookServer.issuer.url}/jwks`,
					discoveryEndpoint: `${hookServer.issuer.url}/.well-known/openid-configuration`,
					mapping: {
						email: "email",
						emailVerified: "email_verified",
						name: "name",
					},
				},
			},
			headers: adminHeaders,
		});

		const signInHeaders = new Headers();
		const res = await authClient.signIn.sso({
			providerId: "hook-reject",
			callbackURL: "https://frontend.example.com/dashboard",
			errorCallbackURL:
				"https://frontend.example.com/auth-error?source=sso#retry",
			fetchOptions: {
				throw: true,
				onSuccess: cookieSetter(signInHeaders),
			},
		});

		let location: string | null = null;
		await betterFetch(res.url, {
			method: "GET",
			redirect: "manual",
			onError(context) {
				location = context.response.headers.get("location");
			},
		});

		let callbackURL = "";
		await betterFetch(location!, {
			method: "GET",
			customFetchImpl,
			headers: signInHeaders,
			onError(context) {
				callbackURL = context.response.headers.get("location") || "";
			},
		});

		const url = new URL(callbackURL);
		expect(url.origin).toBe("https://frontend.example.com");
		expect(url.pathname).toBe("/auth-error");
		expect(url.searchParams.get("source")).toBe("sso");
		expect(url.searchParams.get("error")).toBe("HOOK_REJECTED");
		expect(url.searchParams.get("error_description")).toBe(
			"SSO hook rejected this user",
		);
		expect(url.hash).toBe("#retry");
	});
});

describe("SSO OIDC IDP-initiated bounce", async () => {
	const { customFetchImpl } = await getTestInstance({
		trustedOrigins: ["http://localhost:8080"],
		plugins: [
			sso({
				defaultSSO: [
					{
						domain: "idp-initiated.com",
						providerId: "idp-initiated",
						oidcConfig: {
							issuer: "http://localhost:8080",
							clientId: "idp-initiated-client",
							clientSecret: "idp-initiated-secret",
							pkce: true,
							discoveryEndpoint:
								"http://localhost:8080/.well-known/openid-configuration",
							allowIdpInitiated: true,
						},
					},
					{
						domain: "strict-oidc.com",
						providerId: "strict-oidc",
						oidcConfig: {
							issuer: "http://localhost:8080",
							clientId: "strict-client",
							clientSecret: "strict-secret",
							pkce: true,
							discoveryEndpoint:
								"http://localhost:8080/.well-known/openid-configuration",
						},
					},
				],
			}),
		],
	});

	beforeAll(async () => {
		await server.issuer.keys.generate("RS256");
		await server.start(8080, "localhost");
	});

	afterAll(async () => {
		await server.stop().catch(() => {});
	});

	it("should bounce a stateless OIDC callback to the provider's authorize endpoint when allowIdpInitiated is true", async () => {
		const res = await customFetchImpl(
			"http://localhost:3000/api/auth/sso/callback/idp-initiated?code=idp-issued-code",
			{ method: "GET", redirect: "manual" },
		);

		expect(res.status).toBe(302);
		const location = res.headers.get("location") || "";
		expect(location).toContain("http://localhost:8080/authorize");
		const url = new URL(location);
		expect(url.searchParams.get("state")).toBeTruthy();
		expect(url.searchParams.get("client_id")).toBe("idp-initiated-client");
		expect(url.searchParams.get("code")).toBeNull();
	});

	it("should not bounce when the `code` parameter is empty", async () => {
		const res = await customFetchImpl(
			"http://localhost:3000/api/auth/sso/callback/idp-initiated?code=",
			{ method: "GET", redirect: "manual" },
		);

		expect(res.status).toBe(302);
		const location = res.headers.get("location") || "";
		expect(location).not.toContain("http://localhost:8080/authorize");
	});

	it("should not bounce on an empty `state=` parameter, only on truly stateless callbacks", async () => {
		const res = await customFetchImpl(
			"http://localhost:3000/api/auth/sso/callback/idp-initiated?code=idp-issued-code&state=",
			{ method: "GET", redirect: "manual" },
		);

		expect(res.status).toBe(302);
		const location = res.headers.get("location") || "";
		expect(location).not.toContain("http://localhost:8080/authorize");
		expect(location).toContain("state_not_found");
	});

	it("should carry ssoProviderId in the bounced state when options.redirectURI is configured", async () => {
		const { customFetchImpl: sharedRedirectFetch, auth: sharedRedirectAuth } =
			await getTestInstance({
				trustedOrigins: ["http://localhost:8080"],
				plugins: [
					sso({
						redirectURI: "/sso/callback",
						defaultSSO: [
							{
								domain: "idp-initiated-shared.com",
								providerId: "idp-initiated-shared",
								oidcConfig: {
									issuer: "http://localhost:8080",
									clientId: "idp-initiated-shared-client",
									clientSecret: "idp-initiated-shared-secret",
									pkce: true,
									discoveryEndpoint:
										"http://localhost:8080/.well-known/openid-configuration",
									allowIdpInitiated: true,
								},
							},
						],
					}),
				],
			});

		const res = await sharedRedirectFetch(
			"http://localhost:3000/api/auth/sso/callback/idp-initiated-shared?code=idp-issued-code",
			{ method: "GET", redirect: "manual" },
		);

		expect(res.status).toBe(302);
		const location = res.headers.get("location") || "";
		expect(location).toContain("http://localhost:8080/authorize");
		const url = new URL(location);
		expect(url.searchParams.get("redirect_uri")).toBe(
			"http://localhost:3000/api/auth/sso/callback",
		);
		const stateNonce = url.searchParams.get("state");
		expect(stateNonce).toBeTruthy();

		// The shared callback resolves the provider from the server-only
		// `serverContext` channel, so the bounce must write `ssoProviderId` there
		// and never into the client-controlled top-level state.
		const ctx = await sharedRedirectAuth.$context;
		const verification = await ctx.internalAdapter.findVerificationValue(
			getAuthStateVerificationIdentifier(stateNonce!),
		);
		const parsedState = JSON.parse(verification!.value);
		expect(parsedState.serverContext?.ssoProviderReference?.providerId).toBe(
			"idp-initiated-shared",
		);
		expect(parsedState.ssoProviderId).toBeUndefined();
	});

	it("should redirect to the error page for providers without the flag", async () => {
		const res = await customFetchImpl(
			"http://localhost:3000/api/auth/sso/callback/strict-oidc?code=idp-issued-code",
			{ method: "GET", redirect: "manual" },
		);

		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toContain("state_not_found");
	});
});

describe("OIDC discovery trustedOrigins policy", () => {
	it.each([
		{
			label: "wildcard trustedOrigins",
			trustedOrigins: ["https://*.idp.example.com"],
		},
		{
			label: "dynamic trustedOrigins callback",
			trustedOrigins: () => ["https://tenant.idp.example.com"],
		},
	])(
		"allows public-network OIDC discovery with $label",
		async ({ trustedOrigins }) => {
			const originalFetch = globalThis.fetch;
			const issuer = "https://tenant.idp.example.com";
			const discoveryUrl = `${issuer}/.well-known/openid-configuration`;
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async (input, init) => {
					const url =
						typeof input === "string"
							? input
							: input instanceof URL
								? input.toString()
								: input.url;
					if (url === discoveryUrl) {
						return new Response(
							JSON.stringify({
								issuer,
								authorization_endpoint: `${issuer}/authorize`,
								token_endpoint: `${issuer}/token`,
								jwks_uri: `${issuer}/jwks`,
								userinfo_endpoint: `${issuer}/userinfo`,
							}),
							{
								status: 200,
								headers: { "content-type": "application/json" },
							},
						);
					}
					return originalFetch(input, init);
				});

			try {
				const { auth, signInWithTestUser } = await getTestInstance({
					trustedOrigins,
					plugins: [sso()],
				});
				const { headers } = await signInWithTestUser();

				const provider = await auth.api.registerSSOProvider({
					body: {
						issuer,
						domain: "tenant-public-idp.example.com",
						providerId: "tenant-public-idp",
						oidcConfig: {
							clientId: "test-client",
							clientSecret: "test-secret",
						},
					},
					headers,
				});

				expect(provider.providerId).toBe("tenant-public-idp");
				expect(provider.oidcConfig?.tokenEndpoint).toBe(`${issuer}/token`);
			} finally {
				fetchSpy.mockRestore();
			}
		},
	);

	it.each([
		{
			label: "wildcard trustedOrigins",
			trustedOrigins: ["http://localhost:*"],
		},
		{
			label: "dynamic trustedOrigins callback",
			trustedOrigins: () => ["http://localhost:8080"],
		},
	])(
		"rejects private-network OIDC discovery with $label",
		async ({ trustedOrigins }) => {
			const { auth, signInWithTestUser } = await getTestInstance({
				trustedOrigins,
				plugins: [sso()],
			});
			const { headers } = await signInWithTestUser();

			await expect(
				auth.api.registerSSOProvider({
					body: {
						issuer: "http://localhost:8080",
						domain: "private-wildcard-idp.example.com",
						providerId: "private-wildcard-idp",
						oidcConfig: {
							clientId: "test-client",
							clientSecret: "test-secret",
						},
					},
					headers,
				}),
			).rejects.toMatchObject({
				status: "BAD_REQUEST",
				body: {
					code: "discovery_private_host",
				},
			});
		},
	);
});

describe("SSO domain lookup with domain verification", () => {
	const makeOidcConfig = (id: string) => ({
		clientId: `client-${id}`,
		clientSecret: `secret-${id}`,
		authorizationEndpoint: `https://idp.example.com/${id}/authorize`,
		tokenEndpoint: `https://idp.example.com/${id}/token`,
		jwksEndpoint: `https://idp.example.com/${id}/jwks`,
		discoveryEndpoint: `https://idp.example.com/${id}/.well-known/openid-configuration`,
		skipDiscovery: true,
	});

	it("uses the verified provider when an unverified provider has the same exact domain", async () => {
		const { auth, client, signInWithTestUser } = await getTestInstance(
			{
				trustedOrigins: ["https://idp.example.com"],
				plugins: [sso({ domainVerification: { enabled: true } })],
			},
			{
				clientOptions: {
					plugins: [ssoClient()],
				},
			},
		);
		const { user } = await signInWithTestUser();
		const context = await auth.$context;

		await context.adapter.create({
			model: "ssoProvider",
			data: {
				providerId: "unverified-exact",
				issuer: "https://idp.example.com/unverified-exact",
				domain: "acme.example.com",
				domainVerified: false,
				userId: user.id,
				oidcConfig: JSON.stringify(makeOidcConfig("unverified-exact")),
			},
		});
		await context.adapter.create({
			model: "ssoProvider",
			data: {
				providerId: "verified-exact",
				issuer: "https://idp.example.com/verified-exact",
				domain: "acme.example.com",
				domainVerified: true,
				userId: user.id,
				oidcConfig: JSON.stringify(makeOidcConfig("verified-exact")),
			},
		});

		await auth.api.migrateSSODomainClaims({ body: {} });
		const res = await client.signIn.sso({
			email: "alice@acme.example.com",
			callbackURL: "/dashboard",
			fetchOptions: {
				throw: true,
			},
		});

		expect(res.redirect).toBe(true);
		expect(res.url).toContain(
			"https://idp.example.com/verified-exact/authorize",
		);
		expect(res.url).toContain(
			encodeURIComponent(
				"http://localhost:3000/api/auth/sso/callback/verified-exact",
			),
		);
	});

	it("uses a verified parent-domain provider when an unverified provider has the exact subdomain", async () => {
		const { auth, client, signInWithTestUser } = await getTestInstance(
			{
				trustedOrigins: ["https://idp.example.com"],
				plugins: [sso({ domainVerification: { enabled: true } })],
			},
			{
				clientOptions: {
					plugins: [ssoClient()],
				},
			},
		);
		const { user } = await signInWithTestUser();
		const context = await auth.$context;

		await context.adapter.create({
			model: "ssoProvider",
			data: {
				providerId: "unverified-subdomain",
				issuer: "https://idp.example.com/unverified-subdomain",
				domain: "eu.acme.example.com",
				domainVerified: false,
				userId: user.id,
				oidcConfig: JSON.stringify(makeOidcConfig("unverified-subdomain")),
			},
		});
		await context.adapter.create({
			model: "ssoProvider",
			data: {
				providerId: "verified-parent",
				issuer: "https://idp.example.com/verified-parent",
				domain: "acme.example.com",
				domainVerified: true,
				userId: user.id,
				oidcConfig: JSON.stringify(makeOidcConfig("verified-parent")),
			},
		});

		await auth.api.migrateSSODomainClaims({ body: {} });
		const res = await client.signIn.sso({
			email: "alice@eu.acme.example.com",
			callbackURL: "/dashboard",
			fetchOptions: {
				throw: true,
			},
		});

		expect(res.redirect).toBe(true);
		expect(res.url).toContain(
			"https://idp.example.com/verified-parent/authorize",
		);
	});

	it("uses a verified multi-domain provider when an unverified provider claims one of its domains exactly", async () => {
		const { auth, client, signInWithTestUser } = await getTestInstance(
			{
				trustedOrigins: ["https://idp.example.com"],
				plugins: [sso({ domainVerification: { enabled: true } })],
			},
			{
				clientOptions: {
					plugins: [ssoClient()],
				},
			},
		);
		const { user } = await signInWithTestUser();
		const context = await auth.$context;

		await context.adapter.create({
			model: "ssoProvider",
			data: {
				providerId: "unverified-claimant",
				issuer: "https://idp.example.com/unverified-claimant",
				domain: "target.example.com",
				domainVerified: false,
				userId: user.id,
				oidcConfig: JSON.stringify(makeOidcConfig("unverified-claimant")),
			},
		});
		await context.adapter.create({
			model: "ssoProvider",
			data: {
				providerId: "verified-multi",
				issuer: "https://idp.example.com/verified-multi",
				domain: "primary.example.com,target.example.com",
				domainVerified: true,
				userId: user.id,
				oidcConfig: JSON.stringify(makeOidcConfig("verified-multi")),
			},
		});

		await auth.api.migrateSSODomainClaims({ body: {} });
		const res = await client.signIn.sso({
			email: "bob@target.example.com",
			callbackURL: "/dashboard",
			fetchOptions: {
				throw: true,
			},
		});

		expect(res.redirect).toBe(true);
		expect(res.url).toContain(
			"https://idp.example.com/verified-multi/authorize",
		);
		expect(res.url).toContain(
			encodeURIComponent(
				"http://localhost:3000/api/auth/sso/callback/verified-multi",
			),
		);
	});

	it("uses a verified subdomain/multi-domain provider when an unverified parent-domain provider precedes it on the first page", async () => {
		const { auth, client, signInWithTestUser } = await getTestInstance(
			{
				trustedOrigins: ["https://idp.example.com"],
				plugins: [sso({ domainVerification: { enabled: true } })],
			},
			{
				clientOptions: {
					plugins: [ssoClient()],
				},
			},
		);
		const { user } = await signInWithTestUser();
		const context = await auth.$context;

		await context.adapter.create({
			model: "ssoProvider",
			data: {
				providerId: "unverified-parent",
				issuer: "https://idp.example.com/unverified-parent",
				domain: "example.com",
				domainVerified: false,
				userId: user.id,
				oidcConfig: JSON.stringify(makeOidcConfig("unverified-parent")),
			},
		});
		await context.adapter.create({
			model: "ssoProvider",
			data: {
				providerId: "verified-subdomain",
				issuer: "https://idp.example.com/verified-subdomain",
				domain: "other.example.org,tenant.example.com",
				domainVerified: true,
				userId: user.id,
				oidcConfig: JSON.stringify(makeOidcConfig("verified-subdomain")),
			},
		});

		await auth.api.migrateSSODomainClaims({ body: {} });
		const res = await client.signIn.sso({
			email: "carol@sub.tenant.example.com",
			callbackURL: "/dashboard",
			fetchOptions: {
				throw: true,
			},
		});

		expect(res.redirect).toBe(true);
		expect(res.url).toContain(
			"https://idp.example.com/verified-subdomain/authorize",
		);
		expect(res.url).toContain(
			encodeURIComponent(
				"http://localhost:3000/api/auth/sso/callback/verified-subdomain",
			),
		);
	});
	it("still rejects with 401 when only unverified providers match on exact or first-page lookup", async () => {
		const { auth, client, signInWithTestUser } = await getTestInstance(
			{
				trustedOrigins: ["https://idp.example.com"],
				plugins: [sso({ domainVerification: { enabled: true } })],
				advanced: {
					database: {
						defaultFindManyLimit: 2,
					},
				},
			},
			{
				clientOptions: {
					plugins: [ssoClient()],
				},
			},
		);
		const { user } = await signInWithTestUser();
		const context = await auth.$context;

		await context.adapter.create({
			model: "ssoProvider",
			data: {
				providerId: "unverified-exact",
				issuer: "https://idp.example.com/unverified-exact",
				domain: "only-unverified.example.com",
				domainVerified: false,
				userId: user.id,
				oidcConfig: JSON.stringify(makeOidcConfig("unverified-exact")),
			},
		});
		await context.adapter.create({
			model: "ssoProvider",
			data: {
				providerId: "unverified-first-page",
				issuer: "https://idp.example.com/unverified-first-page",
				domain: "other.example.org,unverified-multi.example.com",
				domainVerified: false,
				userId: user.id,
				oidcConfig: JSON.stringify(makeOidcConfig("unverified-first-page")),
			},
		});

		await auth.api.migrateSSODomainClaims({ body: {} });
		const exactRes = await client.signIn.sso({
			email: "frank@only-unverified.example.com",
			callbackURL: "/dashboard",
		});
		expect(exactRes.error?.status).toBe(401);
		expect(exactRes.error?.message).toBe(
			"Provider domain has not been verified",
		);

		const firstPageRes = await client.signIn.sso({
			email: "grace@sub.unverified-multi.example.com",
			callbackURL: "/dashboard",
		});
		expect(firstPageRes.error?.status).toBe(401);
		expect(firstPageRes.error?.message).toBe(
			"Provider domain has not been verified",
		);
	});

	it("matches the closest legacy parent domain including aliases", async () => {
		const { auth, client, signInWithTestUser } = await getTestInstance(
			{
				trustedOrigins: ["https://idp.example.com"],
				plugins: [sso()],
			},
			{
				clientOptions: {
					plugins: [ssoClient()],
				},
			},
		);
		const { user } = await signInWithTestUser();
		const context = await auth.$context;

		await context.adapter.create({
			model: "ssoProvider",
			data: {
				providerId: "first-parent",
				issuer: "https://idp.example.com/first-parent",
				domain: "example.com",
				userId: user.id,
				oidcConfig: JSON.stringify(makeOidcConfig("first-parent")),
			},
		});
		await context.adapter.create({
			model: "ssoProvider",
			data: {
				providerId: "second-subdomain",
				issuer: "https://idp.example.com/second-subdomain",
				domain: "other.example.org, Team.Example.com",
				userId: user.id,
				oidcConfig: JSON.stringify(makeOidcConfig("second-subdomain")),
			},
		});

		await auth.api.migrateSSODomainClaims({ body: {} });
		const res = await client.signIn.sso({
			email: "heidi@app.team.example.com",
			callbackURL: "/dashboard",
			fetchOptions: {
				throw: true,
			},
		});

		expect(res.redirect).toBe(true);
		expect(new URL(res.url).pathname).toBe("/second-subdomain/authorize");
		expect(res.url).toContain(
			encodeURIComponent(
				"http://localhost:3000/api/auth/sso/callback/second-subdomain",
			),
		);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/13071
 */
describe("OIDC JWKS reuse between sign-ins", async () => {
	const createInstance = () =>
		getTestInstance(
			{
				trustedOrigins: ["http://localhost:8080"],
				plugins: [sso()],
			},
			{ clientOptions: { plugins: [ssoClient()] } },
		);
	const first = await createInstance();
	const second = await createInstance();

	const userinfoHandler = (userInfoResponse: any) => {
		userInfoResponse.body = {
			sub: "jwks-reuse-user",
			email: "jwks-reuse@test.com",
			name: "JWKS Reuse User",
			email_verified: true,
		};
		userInfoResponse.statusCode = 200;
	};
	const tokenHandler = (token: any) => {
		token.payload.sub = "jwks-reuse-user";
		token.payload.email = "jwks-reuse@test.com";
		token.payload.email_verified = true;
		token.payload.name = "JWKS Reuse User";
	};

	beforeAll(async () => {
		await server.issuer.keys.generate("RS256");
		server.service.removeAllListeners("beforeUserinfo");
		server.service.removeAllListeners("beforeTokenSigning");
		server.service.on("beforeUserinfo", userinfoHandler);
		server.service.on("beforeTokenSigning", tokenHandler);
		await server.start(8080, "localhost");

		for (const instance of [first, second]) {
			const { headers } = await instance.signInWithTestUser();
			await instance.auth.api.registerSSOProvider({
				body: {
					issuer: server.issuer.url!,
					domain: "jwks-reuse.com",
					providerId: "jwks-reuse",
					oidcConfig: {
						clientId: "jwks-reuse",
						clientSecret: "jwks-reuse-secret",
						authorizationEndpoint: `${server.issuer.url}/authorize`,
						tokenEndpoint: `${server.issuer.url}/token`,
						jwksEndpoint: `${server.issuer.url}/jwks`,
						discoveryEndpoint: `${server.issuer.url}/.well-known/openid-configuration`,
					},
				},
				headers,
			});
		}
	});

	afterAll(async () => {
		vi.restoreAllMocks();
		server.service.removeListener("beforeUserinfo", userinfoHandler);
		server.service.removeListener("beforeTokenSigning", tokenHandler);
		await server.stop().catch(() => {});
	});

	async function signIn(instance: typeof first) {
		const headers = new Headers();
		const res = await instance.client.signIn.sso({
			email: "user@jwks-reuse.com",
			callbackURL: "/dashboard",
			fetchOptions: { throw: true, onSuccess: instance.cookieSetter(headers) },
		});
		let location: string | null = null;
		await betterFetch(res.url, {
			method: "GET",
			redirect: "manual",
			onError(context) {
				location = context.response.headers.get("location");
			},
		});
		if (!location) throw new Error("No redirect location found");
		let callbackURL = "";
		await betterFetch(location, {
			method: "GET",
			customFetchImpl: instance.customFetchImpl,
			headers,
			onError(context) {
				callbackURL = context.response.headers.get("location") || "";
			},
		});
		return callbackURL;
	}

	it("fetches the provider's keys once per auth instance", async () => {
		const jwksURL = `${server.issuer.url}/jwks`;
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		const jwksFetches = () =>
			fetchSpy.mock.calls.filter(([input]) => String(input) === jwksURL).length;

		expect(await signIn(first)).toContain("/dashboard");
		expect(await signIn(first)).toContain("/dashboard");
		expect(jwksFetches()).toBe(1);

		// Another auth instance keeps its own key sets.
		expect(await signIn(second)).toContain("/dashboard");
		expect(jwksFetches()).toBe(2);
	});
});
