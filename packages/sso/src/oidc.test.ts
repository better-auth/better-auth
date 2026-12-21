import { APIError } from "@better-auth/core/error";
import { createPlaceholderEmail } from "@better-auth/core/utils/email";
import { betterFetch } from "@better-fetch/fetch";
import { createAuthClient } from "better-auth/client";
import { organization } from "better-auth/plugins";
import { getTestInstance } from "better-auth/test";
import {
	createLocalJWKSet,
	decodeJwt,
	decodeProtectedHeader,
	exportJWK,
	generateKeyPair,
	jwtVerify,
} from "jose";
import { OAuth2Server } from "oauth2-mock-server";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { getAuthStateVerificationIdentifier } from "../../better-auth/src/state";
import { sso } from ".";
import { ssoClient } from "./client";
import type {
	SSOMappedUser,
	SSOOptions,
	SSOProfileMappingInput,
} from "./types";

const server = new OAuth2Server();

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

	const resolvePrivateKey = vi.fn(async ({ keyId }: { keyId?: string }) => ({
		privateKeyJwk: privateJwk,
		kid: keyId,
		algorithm: "RS256",
	}));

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
			{ algorithms: ["RS256"] },
		);
		expect(payload.aud).toBe(`${server.issuer.url}/token`);
		// The explicit RFC 10070 type is reserved for issuer-audience assertions.
		expect(decodeProtectedHeader(tokenReq.client_assertion as string).typ).toBe(
			"JWT",
		);
		expect(payload.iss).toBe("private-key-jwt-client");
		expect(payload.sub).toBe("private-key-jwt-client");

		const session = await authClient.getSession({
			fetchOptions: { headers: sessionHeaders },
		});
		expect(session.data?.user.email).toBe("jwt-auth-user@private-key-jwt.com");
	});

	it("signs for the issuer when clientAssertionAudience asks for it", async () => {
		const { headers } = await signInWithTestUser();
		await auth.api.registerSSOProvider({
			headers,
			body: {
				issuer: server.issuer.url!,
				domain: "token-audience.com",
				providerId: "token-audience-provider",
				oidcConfig: {
					clientId: "token-audience-client",
					authorizationEndpoint: `${server.issuer.url}/authorize`,
					tokenEndpoint: `${server.issuer.url}/token`,
					jwksEndpoint: `${server.issuer.url}/jwks`,
					discoveryEndpoint: `${server.issuer.url}/.well-known/openid-configuration`,
					tokenEndpointAuthentication: "private_key_jwt",
					clientAssertionAudience: "issuer",
					privateKeyId: "private-key-jwt-key",
					privateKeyAlgorithm: "RS256",
				},
			},
		});
		capturedTokenRequest = undefined;
		const signInHeaders = new Headers();
		const res = await authClient.signIn.sso({
			providerId: "token-audience-provider",
			callbackURL: "/dashboard",
			fetchOptions: { throw: true, onSuccess: cookieSetter(signInHeaders) },
		});
		await simulateOAuthFlow(res.url, signInHeaders);

		const tokenRequest = capturedTokenRequest as unknown as Record<
			string,
			unknown
		>;
		const assertion = tokenRequest.client_assertion as string;
		// RFC 10070 §4: the issuer is the only audience.
		expect(decodeJwt(assertion).aud).toBe(server.issuer.url);
		expect(decodeProtectedHeader(assertion).typ).toBe(
			"client-authentication+jwt",
		);
	});

	it("signs for the provider's issuer when the stored OIDC config names another", async () => {
		const { headers } = await signInWithTestUser();
		await auth.api.registerSSOProvider({
			headers,
			body: {
				issuer: server.issuer.url!,
				domain: "stale-issuer.com",
				providerId: "stale-issuer-provider",
				oidcConfig: {
					clientId: "stale-issuer-client",
					authorizationEndpoint: `${server.issuer.url}/authorize`,
					tokenEndpoint: `${server.issuer.url}/token`,
					jwksEndpoint: `${server.issuer.url}/jwks`,
					discoveryEndpoint: `${server.issuer.url}/.well-known/openid-configuration`,
					tokenEndpointAuthentication: "private_key_jwt",
					clientAssertionAudience: "issuer",
					privateKeyId: "private-key-jwt-key",
					privateKeyAlgorithm: "RS256",
				},
			},
		});
		// An update that changes only the top-level issuer leaves this value as
		// it was.
		const { adapter } = await auth.$context;
		const stored = await adapter.findOne<{ oidcConfig: string }>({
			model: "ssoProvider",
			where: [{ field: "providerId", value: "stale-issuer-provider" }],
		});
		await adapter.update({
			model: "ssoProvider",
			where: [{ field: "providerId", value: "stale-issuer-provider" }],
			update: {
				oidcConfig: JSON.stringify({
					...JSON.parse(stored!.oidcConfig),
					issuer: "https://stale.example.com",
				}),
			},
		});
		capturedTokenRequest = undefined;
		const signInHeaders = new Headers();
		const res = await authClient.signIn.sso({
			providerId: "stale-issuer-provider",
			callbackURL: "/dashboard",
			fetchOptions: { throw: true, onSuccess: cookieSetter(signInHeaders) },
		});
		await simulateOAuthFlow(res.url, signInHeaders);

		const tokenRequest = capturedTokenRequest as unknown as Record<
			string,
			unknown
		>;
		const assertion = tokenRequest.client_assertion as string;
		expect(decodeJwt(assertion).aud).toBe(server.issuer.url);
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

/**
 * @see https://github.com/better-auth/better-auth/issues/10739
 */
describe("SSO OIDC preferIdToken", async () => {
	const preferIdTokenServer = new OAuth2Server();
	let userInfoCallCount = 0;

	const userinfoHandler = (userInfoResponse: {
		body: Record<string, unknown>;
		statusCode: number;
	}) => {
		userInfoCallCount += 1;
		userInfoResponse.body = {
			sub: "prefer-id-token-sub",
			email: "from-userinfo@test.com",
			name: "UserInfo User",
			picture: "https://test.com/picture.png",
			email_verified: true,
		};
		userInfoResponse.statusCode = 200;
	};

	const tokenHandler = (token: { payload: Record<string, unknown> }) => {
		token.payload.sub = "prefer-id-token-sub";
		token.payload.email = "from-id-token@test.com";
		token.payload.email_verified = true;
		token.payload.name = "ID Token User";
		token.payload.picture = "https://test.com/picture.png";
	};

	const { auth, signInWithTestUser, customFetchImpl, cookieSetter } =
		await getTestInstance({
			trustedOrigins: ["http://localhost:8091"],
			plugins: [sso(), organization()],
		});

	const authClient = createAuthClient({
		plugins: [ssoClient()],
		baseURL: "http://localhost:3000",
		fetchOptions: { customFetchImpl },
	});

	beforeAll(async () => {
		await preferIdTokenServer.issuer.keys.generate("RS256");
		preferIdTokenServer.service.on("beforeUserinfo", userinfoHandler);
		preferIdTokenServer.service.on("beforeTokenSigning", tokenHandler);
		await preferIdTokenServer.start(8091, "localhost");
	});

	afterAll(async () => {
		preferIdTokenServer.service.removeListener(
			"beforeUserinfo",
			userinfoHandler,
		);
		preferIdTokenServer.service.removeListener(
			"beforeTokenSigning",
			tokenHandler,
		);
		await preferIdTokenServer.stop().catch(() => {});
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

	it("should map claims from the ID token and skip UserInfo when preferIdToken is true", async () => {
		userInfoCallCount = 0;
		const { headers } = await signInWithTestUser();
		await auth.api.registerSSOProvider({
			body: {
				issuer: preferIdTokenServer.issuer.url!,
				domain: "prefer-id-token.com",
				providerId: "prefer-id-token",
				oidcConfig: {
					clientId: "test",
					clientSecret: "test",
					authorizationEndpoint: `${preferIdTokenServer.issuer.url}/authorize`,
					tokenEndpoint: `${preferIdTokenServer.issuer.url}/token`,
					jwksEndpoint: `${preferIdTokenServer.issuer.url}/jwks`,
					userInfoEndpoint: `${preferIdTokenServer.issuer.url}/userinfo`,
					discoveryEndpoint: `${preferIdTokenServer.issuer.url}/.well-known/openid-configuration`,
					preferIdToken: true,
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

		const signInHeaders = new Headers();
		const res = await authClient.signIn.sso({
			providerId: "prefer-id-token",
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
		expect(callbackURL).not.toContain("error=invalid_provider");
		expect(userInfoCallCount).toBe(0);

		const session = await authClient.getSession({
			fetchOptions: { headers: sessionHeaders },
		});
		expect(session.data?.user.email).toBe("from-id-token@test.com");
		expect(session.data?.user.name).toBe("ID Token User");
	});

	it("should still prefer UserInfo by default when preferIdToken is not set", async () => {
		userInfoCallCount = 0;
		const { headers } = await signInWithTestUser();
		await auth.api.registerSSOProvider({
			body: {
				issuer: preferIdTokenServer.issuer.url!,
				domain: "default-userinfo.com",
				providerId: "default-userinfo",
				oidcConfig: {
					clientId: "test",
					clientSecret: "test",
					authorizationEndpoint: `${preferIdTokenServer.issuer.url}/authorize`,
					tokenEndpoint: `${preferIdTokenServer.issuer.url}/token`,
					jwksEndpoint: `${preferIdTokenServer.issuer.url}/jwks`,
					userInfoEndpoint: `${preferIdTokenServer.issuer.url}/userinfo`,
					discoveryEndpoint: `${preferIdTokenServer.issuer.url}/.well-known/openid-configuration`,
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

		const signInHeaders = new Headers();
		const res = await authClient.signIn.sso({
			providerId: "default-userinfo",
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
		expect(userInfoCallCount).toBe(1);

		const session = await authClient.getSession({
			fetchOptions: { headers: sessionHeaders },
		});
		expect(session.data?.user.email).toBe("from-userinfo@test.com");
		expect(session.data?.user.name).toBe("UserInfo User");
	});

	it("should fall back to UserInfo when preferIdToken is true but no ID token is returned", async () => {
		userInfoCallCount = 0;
		const stripIdToken = (tokenEndpointResponse: {
			body: { id_token?: string };
		}) => {
			tokenEndpointResponse.body.id_token = undefined;
		};
		const fallbackUserinfoHandler = (userInfoResponse: {
			body: Record<string, unknown>;
			statusCode: number;
		}) => {
			userInfoCallCount += 1;
			userInfoResponse.body = {
				sub: "prefer-fallback-sub",
				email: "prefer-fallback@test.com",
				name: "Prefer Fallback User",
				picture: "https://test.com/picture.png",
				email_verified: true,
			};
			userInfoResponse.statusCode = 200;
		};
		preferIdTokenServer.service.removeListener(
			"beforeUserinfo",
			userinfoHandler,
		);
		preferIdTokenServer.service.on("beforeUserinfo", fallbackUserinfoHandler);
		preferIdTokenServer.service.on("beforeResponse", stripIdToken);

		try {
			const { headers } = await signInWithTestUser();
			await auth.api.registerSSOProvider({
				body: {
					issuer: preferIdTokenServer.issuer.url!,
					domain: "prefer-id-token-fallback.com",
					providerId: "prefer-id-token-fallback",
					oidcConfig: {
						clientId: "test",
						clientSecret: "test",
						authorizationEndpoint: `${preferIdTokenServer.issuer.url}/authorize`,
						tokenEndpoint: `${preferIdTokenServer.issuer.url}/token`,
						jwksEndpoint: `${preferIdTokenServer.issuer.url}/jwks`,
						userInfoEndpoint: `${preferIdTokenServer.issuer.url}/userinfo`,
						discoveryEndpoint: `${preferIdTokenServer.issuer.url}/.well-known/openid-configuration`,
						preferIdToken: true,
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

			const signInHeaders = new Headers();
			const res = await authClient.signIn.sso({
				providerId: "prefer-id-token-fallback",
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
			expect(callbackURL).not.toContain("error=invalid_provider");
			expect(userInfoCallCount).toBe(1);

			const session = await authClient.getSession({
				fetchOptions: { headers: sessionHeaders },
			});
			expect(session.data?.user.email).toBe("prefer-fallback@test.com");
			expect(session.data?.user.name).toBe("Prefer Fallback User");
		} finally {
			preferIdTokenServer.service.removeListener(
				"beforeResponse",
				stripIdToken,
			);
			preferIdTokenServer.service.removeListener(
				"beforeUserinfo",
				fallbackUserinfoHandler,
			);
			preferIdTokenServer.service.on("beforeUserinfo", userinfoHandler);
		}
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

/**
 * @see https://github.com/better-auth/better-auth/issues/10209
 */
describe("OIDC providers without an email claim", async () => {
	let mapper: NonNullable<SSOOptions["mapProfileToUser"]> = () => ({});
	let provisionedUserInfo: Record<string, unknown> | undefined;
	let roleUserInfo: Record<string, unknown> | undefined;
	let tokenClaims: Record<string, unknown> = {};
	const { auth, client, signInWithTestUser, customFetchImpl, cookieSetter } =
		await getTestInstance(
			{
				trustedOrigins: ["http://localhost:8080"],
				plugins: [
					sso({
						trustEmailVerified: true,
						// Each test registers its own provider for the same test user.
						providersLimit: 20,
						mapProfileToUser: (input) => mapper(input),
						provisionUser: async ({ userInfo }) => {
							provisionedUserInfo = userInfo;
						},
						organizationProvisioning: {
							getRole: async ({ userInfo }) => {
								roleUserInfo = userInfo;
								return "member";
							},
						},
					}),
					organization(),
				],
			},
			{ clientOptions: { plugins: [ssoClient()] } },
		);
	const placeholderEmail = (input: SSOProfileMappingInput) =>
		createPlaceholderEmail({
			identifier: input.accountKey.accountId,
			namespace: input.providerId,
		});

	beforeAll(async () => {
		await server.issuer.keys.generate("RS256");
		await server.start(8080, "localhost");
		// Earlier suites leave listeners that set an email on the shared server.
		server.service.removeAllListeners("beforeUserinfo");
		server.service.removeAllListeners("beforeTokenSigning");
		server.service.on("beforeTokenSigning", (token) => {
			token.payload.sub = "subject-without-email";
			token.payload.name = "No Email User";
			Object.assign(token.payload, tokenClaims);
		});
	});

	beforeEach(() => {
		mapper = () => ({});
		tokenClaims = {};
		provisionedUserInfo = undefined;
		roleUserInfo = undefined;
	});

	afterAll(async () => {
		server.service.removeAllListeners("beforeTokenSigning");
		await server.stop();
	});

	async function signInThroughProvider(
		providerId: string,
		{ withOrganization = false } = {},
	) {
		const { headers } = await signInWithTestUser();
		const organizationId = withOrganization
			? (
					await auth.api.createOrganization({
						body: { name: providerId, slug: providerId },
						headers,
					})
				)?.id
			: undefined;
		await auth.api.registerSSOProvider({
			body: {
				providerId,
				issuer: server.issuer.url!,
				domain: `${providerId}.example.com`,
				organizationId,
				oidcConfig: {
					clientId: `${providerId}-client`,
					clientSecret: "test-client-secret",
					skipDiscovery: true,
					authorizationEndpoint: `${server.issuer.url!}/authorize`,
					tokenEndpoint: `${server.issuer.url!}/token`,
					jwksEndpoint: `${server.issuer.url!}/jwks`,
					pkce: false,
				},
			},
			headers,
		});
		const signInHeaders = new Headers();
		const res = await client.signIn.sso({
			providerId,
			callbackURL: "/dashboard",
			fetchOptions: { throw: true, onSuccess: cookieSetter(signInHeaders) },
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
		const sessionHeaders = new Headers();
		await betterFetch(location!, {
			method: "GET",
			customFetchImpl,
			headers: signInHeaders,
			onError(context) {
				callbackURL = context.response.headers.get("location") || "";
				cookieSetter(sessionHeaders)(context);
			},
		});
		const session = await auth.api.getSession({ headers: sessionHeaders });
		return { callbackURL, user: session?.user };
	}

	it("creates the user with the email returned by mapProfileToUser", async () => {
		let mappingInput: SSOProfileMappingInput | undefined;
		mapper = (input) => {
			mappingInput = input;
			return { email: input.providerUser.email ?? placeholderEmail(input) };
		};

		const { callbackURL, user } = await signInThroughProvider("no-email-oidc", {
			withOrganization: true,
		});

		expect(callbackURL).toContain("/dashboard");
		expect(mappingInput).toMatchObject({
			protocol: "oidc",
			providerId: "no-email-oidc",
			accountKey: { accountId: "subject-without-email" },
			providerClaims: { sub: "subject-without-email" },
			verifiedIdTokenClaims: { sub: "subject-without-email" },
		});
		expect(mappingInput?.providerUser.email).toBeUndefined();
		const placeholder =
			"subject-without-email@no-email-oidc.placeholder.invalid";
		expect(user).toMatchObject({ email: placeholder, emailVerified: false });
		expect(provisionedUserInfo?.email).toBe(placeholder);
		expect(roleUserInfo?.email).toBe(placeholder);
	});

	it("rejects the sign-in when neither the provider nor mapProfileToUser yields an email", async () => {
		const { callbackURL, user } = await signInThroughProvider(
			"still-no-email-oidc",
		);

		expect(callbackURL).toContain("missing_user_info");
		expect(user).toBeUndefined();
	});

	it("rejects the sign-in when mapProfileToUser discards the provider's email", async () => {
		tokenClaims = { email: "discarded@discarded-email-oidc.example.com" };
		mapper = () => ({ email: null });

		const { callbackURL, user } = await signInThroughProvider(
			"discarded-email-oidc",
		);

		expect(callbackURL).toContain("missing_user_info");
		expect(user).toBeUndefined();
	});

	it("applies the name and image returned by mapProfileToUser", async () => {
		mapper = (input) => ({
			email: placeholderEmail(input),
			name: "Mapped Name",
			image: "https://example.com/mapped.png",
		});

		const { user } = await signInThroughProvider("mapped-fields-oidc");

		expect(user).toMatchObject({
			name: "Mapped Name",
			image: "https://example.com/mapped.png",
			emailVerified: false,
		});
	});

	it("does not carry the provider's email verification to a replaced email", async () => {
		tokenClaims = {
			email: "verified@replaced-email-oidc.example.com",
			email_verified: true,
		};
		mapper = () => ({ email: "other@replaced-email-oidc.example.com" });

		const { user } = await signInThroughProvider("replaced-email-oidc");

		expect(user).toMatchObject({
			email: "other@replaced-email-oidc.example.com",
			emailVerified: false,
		});
	});

	it("keeps the provider's email verification when the email is unchanged", async () => {
		tokenClaims = {
			email: "Verified@kept-email-oidc.example.com",
			email_verified: true,
		};
		mapper = () => ({
			email: "verified@kept-email-oidc.example.com",
			name: "Mapped Name",
		});

		const { user } = await signInThroughProvider("kept-email-oidc");

		expect(user).toMatchObject({
			email: "verified@kept-email-oidc.example.com",
			emailVerified: true,
		});
	});

	it("passes the provider's own email through even when it is not a common address", async () => {
		tokenClaims = { email: "user@intranet" };
		mapper = ({ providerUser }) => ({ email: providerUser.email });

		const { callbackURL, user } = await signInThroughProvider(
			"intranet-email-oidc",
		);

		expect(callbackURL).toContain("/dashboard");
		expect(user?.email).toBe("user@intranet");
	});

	it("ignores an emailVerified value returned by mapProfileToUser", async () => {
		tokenClaims = {
			email: "directory-user@asserted-verified-oidc.example.com",
			email_verified: false,
		};
		mapper = () => ({
			email: "directory-user@asserted-verified-oidc.example.com",
			// @ts-expect-error mapProfileToUser cannot set emailVerified
			emailVerified: true,
		});

		const { user } = await signInThroughProvider("asserted-verified-oidc");

		expect(user).toMatchObject({
			email: "directory-user@asserted-verified-oidc.example.com",
			emailVerified: false,
		});
	});

	it("redirects with a stable error when mapProfileToUser throws", async () => {
		mapper = () => {
			throw new APIError("FORBIDDEN", {
				code: "NOT_IN_DIRECTORY",
				message: "directory unavailable",
			});
		};

		const { callbackURL, user } = await signInThroughProvider("failing-oidc");

		expect(callbackURL).toContain("error=SSO_PROFILE_MAPPING_FAILED");
		expect(callbackURL).not.toContain("NOT_IN_DIRECTORY");
		expect(callbackURL).not.toContain("directory");
		expect(user).toBeUndefined();
	});

	it.each([
		["undefined", undefined],
		["an array email", { email: ["a@invalid-result-oidc.example.com"] }],
		[
			"a throwing email getter",
			{
				get email(): string {
					throw new Error("getter failed");
				},
			},
		],
	])(
		"redirects with a stable error when mapProfileToUser returns %s",
		async (label, result) => {
			mapper = () => result as unknown as SSOMappedUser;

			const { callbackURL, user } = await signInThroughProvider(
				`invalid-result-oidc-${label.replace(/\W+/g, "-")}`,
			);

			expect(callbackURL).toContain("error=SSO_PROFILE_MAPPING_FAILED");
			expect(user).toBeUndefined();
		},
	);
});
