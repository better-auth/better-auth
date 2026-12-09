import type { BetterAuthOptions } from "@better-auth/core";
import { getTestInstance } from "better-auth/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Passkey, PasskeyOptions } from ".";
import { passkey } from ".";
import { wildcardHostCoversRpID } from "./utils";

const serverMocks = vi.hoisted(() => ({
	verifyRegistrationResponse: vi.fn(),
	verifyAuthenticationResponse: vi.fn(),
}));

vi.mock("@simplewebauthn/server", async () => {
	const actual = await vi.importActual<typeof import("@simplewebauthn/server")>(
		"@simplewebauthn/server",
	);
	return {
		...actual,
		verifyRegistrationResponse: serverMocks.verifyRegistrationResponse,
		verifyAuthenticationResponse: serverMocks.verifyAuthenticationResponse,
	};
});

const RP_ORIGIN = "http://localhost:3000";
// RP ID matching permits this sibling host, but origin matching must reject it.
const SIBLING_ORIGIN = "http://sibling.localhost:3000";
const FRONTEND_ORIGIN = "https://app.example.com";

const encodeClientData = (origin: string) =>
	Buffer.from(JSON.stringify({ type: "webauthn.get", origin })).toString(
		"base64url",
	);

const mockAuthenticationResponse = {
	id: "mockCredentialID",
	rawId: "mockRawId",
	response: {
		clientDataJSON: "mockClientDataJSON",
		authenticatorData: "mockAuthenticatorData",
		signature: "mockSignature",
		userHandle: "mockUserHandle",
	},
	type: "public-key" as const,
	clientExtensionResults: {},
};

const mockRegistrationResponse = {
	id: "credential-id",
	response: { transports: ["internal"] },
};

const mockRegistrationVerification = {
	verified: true,
	registrationInfo: {
		aaguid: "test-aaguid",
		credentialDeviceType: "singleDevice",
		credentialBackedUp: false,
		credential: {
			id: "credential-id",
			publicKey: new Uint8Array([1, 2, 3]),
			counter: 0,
		},
	},
};

/**
 * Seeds a credential and challenge so verification reaches the WebAuthn check.
 */
async function prepareAuthentication<O extends Partial<BetterAuthOptions>>(
	instance: Awaited<ReturnType<typeof getTestInstance<O, {}>>>,
	headers: Headers,
	origin = RP_ORIGIN,
) {
	const { auth, customFetchImpl, cookieSetter } = instance;
	const ctx = await auth.$context;
	// Read the seeded user directly: signing in from a host outside
	// `allowedHosts` would fail.
	const found = await ctx.internalAdapter.findUserByEmail(
		instance.testUser.email,
	);
	const user = found!.user;
	await ctx.adapter.create({
		model: "passkey",
		data: {
			userId: user.id,
			name: "mock",
			publicKey: "mockPublicKey",
			credentialID: "mockCredentialID",
			counter: 0,
			deviceType: "singleDevice",
			createdAt: new Date(),
			backedUp: false,
			transports: "mockTransports",
			aaguid: "mockAAGUID",
		} satisfies Omit<Passkey, "id">,
	});
	const res = await customFetchImpl(
		`${origin}/api/auth/passkey/generate-authenticate-options`,
		{ headers },
	);
	cookieSetter(headers)({ response: res });
	serverMocks.verifyAuthenticationResponse.mockResolvedValueOnce({
		verified: true,
		authenticationInfo: { newCounter: 1 },
	});
	return user;
}

afterEach(() => {
	serverMocks.verifyRegistrationResponse.mockReset();
	serverMocks.verifyAuthenticationResponse.mockReset();
});

/**
 * RP ID matching admits sibling origins, so verification must use server configuration.
 */
describe("passkey expected origin", () => {
	it("verifies authentication against the server origin, not the Origin header", async () => {
		const instance = await getTestInstance({
			plugins: [passkey()],
		});
		const headers = new Headers({
			origin: SIBLING_ORIGIN,
		});
		const user = await prepareAuthentication(instance, headers);

		// Direct server-side invocation: no origin middleware runs here, the
		// forwarded header is the only client-controlled input.
		const response = await instance.auth.api.verifyPasskeyAuthentication({
			headers,
			body: {
				response: mockAuthenticationResponse,
			},
		});
		expect(response.user.id).toBe(user.id);

		expect(serverMocks.verifyAuthenticationResponse).toHaveBeenCalledTimes(1);
		const call = serverMocks.verifyAuthenticationResponse.mock.calls[0]![0];
		expect(call.expectedOrigin).toEqual([RP_ORIGIN]);
		expect(call.expectedOrigin).not.toContain(SIBLING_ORIGIN);
	});

	it("verifies registration against the server origin, not the Origin header", async () => {
		const instance = await getTestInstance({
			plugins: [passkey()],
		});
		const { headers } = await instance.signInWithTestUser();
		headers.set("origin", SIBLING_ORIGIN);
		await instance.client.$fetch("/passkey/generate-register-options", {
			method: "GET",
			headers,
			onResponse: instance.cookieSetter(headers),
		});
		serverMocks.verifyRegistrationResponse.mockResolvedValueOnce(
			mockRegistrationVerification,
		);

		await instance.auth.api.verifyPasskeyRegistration({
			headers,
			body: {
				response: mockRegistrationResponse,
			},
		});

		expect(serverMocks.verifyRegistrationResponse).toHaveBeenCalledTimes(1);
		const call = serverMocks.verifyRegistrationResponse.mock.calls[0]![0];
		expect(call.expectedOrigin).toEqual([RP_ORIGIN]);
		expect(call.expectedOrigin).not.toContain(SIBLING_ORIGIN);
	});

	it("ignores a sibling origin even when a wildcard trusted origin admits it over HTTP", async () => {
		const instance = await getTestInstance({
			plugins: [passkey()],
			trustedOrigins: ["http://*.localhost:3000"],
		});
		const headers = new Headers({
			origin: SIBLING_ORIGIN,
		});
		await prepareAuthentication(instance, headers);
		headers.set("content-type", "application/json");

		// Through the HTTP handler the CSRF allowlist lets the sibling origin
		// in. The WebAuthn origin pin must still not be derived from it.
		const res = await instance.customFetchImpl(
			`${RP_ORIGIN}/api/auth/passkey/verify-authentication`,
			{
				method: "POST",
				headers,
				body: JSON.stringify({
					response: mockAuthenticationResponse,
				}),
			},
		);
		expect(res.status).toBe(200);

		expect(serverMocks.verifyAuthenticationResponse).toHaveBeenCalledTimes(1);
		const call = serverMocks.verifyAuthenticationResponse.mock.calls[0]![0];
		expect(call.expectedOrigin).toEqual([RP_ORIGIN]);
	});

	it.for([
		{
			label: "a frontend origin listed exactly in trustedOrigins",
			trustedOrigins: [FRONTEND_ORIGIN],
			reported: FRONTEND_ORIGIN,
			expected: [RP_ORIGIN, FRONTEND_ORIGIN],
		},
		{
			label: "not a sibling origin that only a wildcard admits",
			trustedOrigins: ["http://*.localhost:3000"],
			reported: SIBLING_ORIGIN,
			expected: [RP_ORIGIN],
		},
		{
			label: "not an untrusted origin",
			trustedOrigins: [],
			reported: FRONTEND_ORIGIN,
			expected: [RP_ORIGIN],
		},
	])(
		"accepts the origin the credential reports only for $label",
		async ({ trustedOrigins, reported, expected }) => {
			const instance = await getTestInstance({
				plugins: [passkey()],
				trustedOrigins,
			});
			const headers = new Headers();
			await prepareAuthentication(instance, headers);

			await instance.auth.api.verifyPasskeyAuthentication({
				headers,
				body: {
					response: {
						...mockAuthenticationResponse,
						response: {
							...mockAuthenticationResponse.response,
							clientDataJSON: encodeClientData(reported),
						},
					},
				},
			});

			const call = serverMocks.verifyAuthenticationResponse.mock.calls[0]![0];
			expect(call.expectedOrigin).toEqual(expected);
		},
	);

	it("uses the configured origins verbatim, as a list, regardless of the request", async () => {
		const configured = ["https://app.example.com", "https://admin.example.com"];
		const instance = await getTestInstance({
			plugins: [
				passkey({
					origin: configured,
				}),
			],
		});
		const headers = new Headers({
			origin: SIBLING_ORIGIN,
		});
		await prepareAuthentication(instance, headers);

		await instance.auth.api.verifyPasskeyAuthentication({
			headers,
			body: {
				response: mockAuthenticationResponse,
			},
		});

		const call = serverMocks.verifyAuthenticationResponse.mock.calls[0]![0];
		expect(call.expectedOrigin).toEqual(configured);
	});

	it("accepts a single configured origin string", async () => {
		const instance = await getTestInstance({
			plugins: [
				passkey({
					origin: "https://app.example.com",
				}),
			],
		});
		const headers = new Headers({
			origin: SIBLING_ORIGIN,
		});
		await prepareAuthentication(instance, headers);

		await instance.auth.api.verifyPasskeyAuthentication({
			headers,
			body: {
				response: mockAuthenticationResponse,
			},
		});

		const call = serverMocks.verifyAuthenticationResponse.mock.calls[0]![0];
		expect(call.expectedOrigin).toEqual(["https://app.example.com"]);
	});

	it("fails closed when no server-side origin can be determined", async () => {
		const instance = await getTestInstance({
			plugins: [passkey()],
			baseURL: undefined,
		});
		const headers = new Headers({
			origin: SIBLING_ORIGIN,
		});
		await prepareAuthentication(instance, headers);

		// Direct call with no configured baseURL: nothing server-side pins the
		// origin, so the header must not be used as a fallback.
		await expect(
			instance.auth.api.verifyPasskeyAuthentication({
				headers,
				body: {
					response: mockAuthenticationResponse,
				},
			}),
		).rejects.toMatchObject({
			status: "INTERNAL_SERVER_ERROR",
			body: { code: "ORIGIN_NOT_CONFIGURED" },
		});
		expect(serverMocks.verifyAuthenticationResponse).not.toHaveBeenCalled();
	});

	it("does not derive the expected origin from x-forwarded-host when baseURL is unset", async () => {
		const instance = await getTestInstance({
			plugins: [passkey()],
			baseURL: undefined,
			advanced: {
				trustedProxyHeaders: true,
			},
		});
		const headers = new Headers({
			origin: SIBLING_ORIGIN,
			"x-forwarded-host": "sibling.localhost:3000",
			"x-forwarded-proto": "http",
		});
		await prepareAuthentication(instance, headers);
		headers.set("content-type", "application/json");

		await instance.customFetchImpl(
			`${RP_ORIGIN}/api/auth/passkey/verify-authentication`,
			{
				method: "POST",
				headers,
				body: JSON.stringify({
					response: mockAuthenticationResponse,
				}),
			},
		);

		expect(serverMocks.verifyAuthenticationResponse).toHaveBeenCalledTimes(1);
		const call = serverMocks.verifyAuthenticationResponse.mock.calls[0]![0];
		expect(call.expectedOrigin).toEqual([RP_ORIGIN]);
	});

	it("derives the expected origin from the validated allowed host under a dynamic baseURL", async () => {
		const instance = await getTestInstance({
			plugins: [passkey()],
			baseURL: {
				allowedHosts: ["localhost:3000", "sibling.localhost:3000"],
				protocol: "http",
			},
		});
		const headers = new Headers({
			origin: SIBLING_ORIGIN,
		});
		await prepareAuthentication(instance, headers);
		headers.set("content-type", "application/json");

		await instance.customFetchImpl(
			`${SIBLING_ORIGIN}/api/auth/passkey/verify-authentication`,
			{
				method: "POST",
				headers,
				body: JSON.stringify({
					response: mockAuthenticationResponse,
				}),
			},
		);

		const call = serverMocks.verifyAuthenticationResponse.mock.calls[0]![0];
		expect(call.expectedOrigin).toEqual([SIBLING_ORIGIN]);
	});

	it.for([
		{ allowedHosts: ["*.localhost:3000"], rpID: "localhost", covers: true },
		{ allowedHosts: ["app-?.localhost:3000"], rpID: "localhost", covers: true },
		{
			allowedHosts: ["example.com", "*.vercel.app"],
			rpID: "example.com",
			covers: false,
		},
		{ allowedHosts: ["*.localhost:3000"], rpID: undefined, covers: false },
		{
			allowedHosts: ["*.localhost:3000"],
			rpID: undefined,
			expectedRPID: ["chrome-extension://id", "localhost"],
			covers: true,
		},
		{
			allowedHosts: ["*.localhost:3000"],
			rpID: "example.com",
			expectedRPID: "example.com",
			covers: false,
		},
		{ allowedHosts: ["*.Localhost:3000"], rpID: "localhost.", covers: true },
		{
			allowedHosts: ["*.localhost:3000"],
			rpID: undefined,
			allowedRPIDs: ["extension-id", "localhost"],
			covers: true,
		},
		{ allowedHosts: ["*ample.com"], rpID: "example.com", covers: true },
		{ allowedHosts: ["ex*ample.com"], rpID: "example.com", covers: true },
		{ allowedHosts: ["*.ex*ample.com"], rpID: "example.com", covers: true },
		{
			allowedHosts: ["*ample.com"],
			rpID: undefined,
			expectedRPID: "example.com",
			covers: true,
		},
		{
			allowedHosts: ["*ample.com"],
			rpID: undefined,
			allowedRPIDs: ["example.com"],
			covers: true,
		},
		{ allowedHosts: ["*.ample.com"], rpID: "example.com", covers: false },
		{
			allowedHosts: ["*.ample.com"],
			rpID: undefined,
			expectedRPID: "example.com",
			covers: false,
		},
		{ allowedHosts: ["*.example.com"], rpID: "example.com", covers: true },
		{ allowedHosts: ["*.sub.example.com"], rpID: "example.com", covers: true },
		{ allowedHosts: ["sub*.example.com"], rpID: "example.com", covers: true },
		{ allowedHosts: ["example.*"], rpID: "example.com", covers: true },
		{ allowedHosts: ["e?ample.com"], rpID: "example.com", covers: false },
		{ allowedHosts: ["e?ample.com:443"], rpID: "example.com", covers: false },
		{ allowedHosts: ["e?ample.com:*"], rpID: "example.com", covers: true },
		{ allowedHosts: ["o?ample.com:*"], rpID: "example.com", covers: false },
		{ allowedHosts: ["sub.e?ample.com:*"], rpID: "example.com", covers: true },
		{ allowedHosts: ["sub.o?ample.com:*"], rpID: "example.com", covers: false },
		{ allowedHosts: ["example.com:*"], rpID: "example.com", covers: true },
		{ allowedHosts: ["app.example.com:*"], rpID: "example.com", covers: true },
		{ allowedHosts: ["example.com:844?"], rpID: "example.com", covers: true },
		{ allowedHosts: ["other.com:*"], rpID: "example.com", covers: false },
		{ allowedHosts: ["?.com:*"], rpID: "example.com", covers: false },
		{ allowedHosts: ["?.ample.com:*"], rpID: "example.com", covers: false },
		{ allowedHosts: ["example.co?"], rpID: "example.com", covers: false },
		{ allowedHosts: ["?.example.com"], rpID: "example.com", covers: true },
		{ allowedHosts: ["sub.?xample.com"], rpID: "example.com", covers: true },
		{ allowedHosts: ["example.com?844?"], rpID: "example.com", covers: true },
		{ allowedHosts: ["e?ample.com?844?"], rpID: "example.com", covers: true },
		{
			allowedHosts: ["sub.example.com?844?"],
			rpID: "example.com",
			covers: true,
		},
		{ allowedHosts: ["o?ample.com?844?"], rpID: "example.com", covers: false },
		{ allowedHosts: ["example.com?"], rpID: "example.com", covers: false },
	])(
		"treats allowedHosts $allowedHosts as covering rpID $rpID, expectedRPID $expectedRPID, or allowedRPIDs $allowedRPIDs: $covers",
		({
			allowedHosts,
			rpID,
			expectedRPID,
			allowedRPIDs,
			covers,
		}: {
			allowedHosts: string[];
			rpID: string | undefined;
			expectedRPID?: string | string[];
			allowedRPIDs?: string[];
			covers: boolean;
		}) => {
			expect(
				wildcardHostCoversRpID(
					{ rpID, expectedRPID, allowedRPIDs },
					{ allowedHosts },
				),
			).toBe(covers);
		},
	);
});

/**
 * One `passkey()` result can be shared by several auth instances, so the
 * origin source must follow each instance's own `baseURL`.
 */
describe("passkey shared across auth instances", () => {
	it.for([
		{
			label: "static baseURL instance built first",
			staticFirst: true,
		},
		{
			label: "request-derived instance built first",
			staticFirst: false,
		},
	])(
		"keeps each instance's origin source when the $label",
		async ({ staticFirst }) => {
			const plugin = passkey();
			const buildStatic = () =>
				getTestInstance({
					plugins: [plugin],
				});
			const buildRequest = () =>
				getTestInstance({
					plugins: [plugin],
					baseURL: undefined,
					advanced: {
						trustedProxyHeaders: true,
					},
				});
			const requestFirst = staticFirst ? null : await buildRequest();
			const staticInstance = await buildStatic();
			const requestInstance = requestFirst ?? (await buildRequest());

			const staticHeaders = new Headers();
			await prepareAuthentication(staticInstance, staticHeaders);
			await expect(
				staticInstance.auth.api.verifyPasskeyAuthentication({
					headers: staticHeaders,
					body: {
						response: mockAuthenticationResponse,
					},
				}),
			).resolves.toBeDefined();
			expect(
				serverMocks.verifyAuthenticationResponse.mock.calls[0]![0]
					.expectedOrigin,
			).toEqual([RP_ORIGIN]);

			const requestHeaders = new Headers({
				origin: SIBLING_ORIGIN,
				"x-forwarded-host": "sibling.localhost:3000",
				"x-forwarded-proto": "http",
			});
			await prepareAuthentication(requestInstance, requestHeaders);
			requestHeaders.set("content-type", "application/json");
			await requestInstance.customFetchImpl(
				`${RP_ORIGIN}/api/auth/passkey/verify-authentication`,
				{
					method: "POST",
					headers: requestHeaders,
					body: JSON.stringify({
						response: mockAuthenticationResponse,
					}),
				},
			);
			expect(
				serverMocks.verifyAuthenticationResponse.mock.calls[1]![0]
					.expectedOrigin,
			).toEqual([RP_ORIGIN]);
		},
	);
});

/**
 * Under a wildcard allowed host that covers the `rpID`, any sibling host can
 * produce assertions for it, so only origins listed exactly in
 * `trustedOrigins` count, never the host the request names.
 *
 * @see https://github.com/better-auth/better-auth/issues/12213
 */
describe("passkey origin under a wildcard allowed host", () => {
	const TENANT_ORIGIN = "http://tenant.localhost:3000";
	const createTenantInstance = (
		options: PasskeyOptions = { rpID: "localhost" },
	) =>
		getTestInstance({
			plugins: [passkey(options)],
			baseURL: {
				allowedHosts: ["localhost:3000", "*.localhost:3000"],
				protocol: "http",
			},
			// The app vouches for tenant hosts it knows, per request.
			trustedOrigins: async (request) =>
				request?.headers.get("origin") === TENANT_ORIGIN ? [TENANT_ORIGIN] : [],
		});

	const verifyAuthenticationFrom = async (
		instance: Awaited<ReturnType<typeof createTenantInstance>>,
		origin: string,
	) => {
		const headers = new Headers();
		await prepareAuthentication(instance, headers);
		headers.set("origin", origin);
		headers.set("content-type", "application/json");
		const res = await instance.customFetchImpl(
			`${origin}/api/auth/passkey/verify-authentication`,
			{
				method: "POST",
				headers,
				body: JSON.stringify({
					response: {
						...mockAuthenticationResponse,
						response: {
							...mockAuthenticationResponse.response,
							clientDataJSON: encodeClientData(origin),
						},
					},
				}),
			},
		);
		return {
			status: res.status,
			call: serverMocks.verifyAuthenticationResponse.mock.calls[0]?.[0],
		};
	};

	it("accepts a tenant origin that a trustedOrigins function vouches for", async () => {
		const instance = await createTenantInstance();
		const { status, call } = await verifyAuthenticationFrom(
			instance,
			TENANT_ORIGIN,
		);
		expect(status).toBe(200);
		expect(call.expectedOrigin).toEqual([TENANT_ORIGIN]);
	});

	it("rejects a sibling origin that only the wildcard admits", async () => {
		const instance = await createTenantInstance();
		const { status } = await verifyAuthenticationFrom(instance, SIBLING_ORIGIN);
		expect(status).toBe(400);
		expect(serverMocks.verifyAuthenticationResponse).not.toHaveBeenCalled();
	});

	it("rejects a sibling origin when expectedRPID lists an RP ID the wildcard covers", async () => {
		const instance = await createTenantInstance({ expectedRPID: "localhost" });
		const { status } = await verifyAuthenticationFrom(instance, SIBLING_ORIGIN);
		expect(status).toBe(400);
		expect(serverMocks.verifyAuthenticationResponse).not.toHaveBeenCalled();
	});

	it("rejects a sibling origin when a partial-label wildcard allowed host covers expectedRPID", async () => {
		const instance = await getTestInstance({
			plugins: [passkey({ expectedRPID: "localhost" })],
			baseURL: {
				allowedHosts: ["localhost:3000", "*alhost:3000"],
				protocol: "http",
			},
			trustedOrigins: async (request) =>
				request?.headers.get("origin") === TENANT_ORIGIN ? [TENANT_ORIGIN] : [],
		});
		const { status } = await verifyAuthenticationFrom(instance, SIBLING_ORIGIN);
		expect(status).toBe(400);
		expect(serverMocks.verifyAuthenticationResponse).not.toHaveBeenCalled();
	});

	it.for(["e?ample.com", "example.co?"])(
		"accepts https://example.com when fixed-length ? wildcard %s cannot match subdomains of rpID",
		async (allowedHost) => {
			const origin = "https://example.com";
			const instance = await getTestInstance({
				plugins: [passkey({ rpID: "example.com" })],
				baseURL: {
					allowedHosts: [allowedHost],
					protocol: "https",
				},
			});
			const headers = new Headers();
			await prepareAuthentication(instance, headers, origin);
			headers.set("origin", origin);
			headers.set("content-type", "application/json");
			const res = await instance.customFetchImpl(
				`${origin}/api/auth/passkey/verify-authentication`,
				{
					method: "POST",
					headers,
					body: JSON.stringify({
						response: {
							...mockAuthenticationResponse,
							response: {
								...mockAuthenticationResponse.response,
								clientDataJSON: encodeClientData(origin),
							},
						},
					}),
				},
			);
			expect(res.status).toBe(200);
			const call = serverMocks.verifyAuthenticationResponse.mock.calls[0]![0];
			expect(call.expectedOrigin).toEqual([origin]);
		},
	);

	it.for(["e?ample.com:*", "example.com?844?"])(
		"rejects an untrusted port origin when port-matching wildcard %s covers rpID",
		async (allowedHost) => {
			const untrustedPortOrigin = "https://example.com:8443";
			const instance = await getTestInstance({
				plugins: [passkey({ rpID: "example.com" })],
				baseURL: {
					allowedHosts: ["example.com", allowedHost],
					protocol: "https",
				},
				trustedOrigins: ["https://example.com"],
			});
			const headers = new Headers();
			await prepareAuthentication(instance, headers, untrustedPortOrigin);
			headers.set("origin", untrustedPortOrigin);
			headers.set("content-type", "application/json");
			const res = await instance.customFetchImpl(
				`${untrustedPortOrigin}/api/auth/passkey/verify-authentication`,
				{
					method: "POST",
					headers,
					body: JSON.stringify({
						response: {
							...mockAuthenticationResponse,
							response: {
								...mockAuthenticationResponse.response,
								clientDataJSON: encodeClientData(untrustedPortOrigin),
							},
						},
					}),
				},
			);
			expect(res.status).toBe(400);
			expect(serverMocks.verifyAuthenticationResponse).not.toHaveBeenCalled();
		},
	);

	it("rejects an untrusted port origin when rpID is implicit under a port-wildcard allowed host", async () => {
		const untrustedPortOrigin = "https://example.com:8443";
		const instance = await getTestInstance({
			plugins: [passkey()],
			baseURL: {
				allowedHosts: ["example.com", "example.com:*"],
				protocol: "https",
			},
			trustedOrigins: ["https://example.com"],
		});
		const headers = new Headers();
		await prepareAuthentication(instance, headers, untrustedPortOrigin);
		headers.set("origin", untrustedPortOrigin);
		headers.set("content-type", "application/json");
		const res = await instance.customFetchImpl(
			`${untrustedPortOrigin}/api/auth/passkey/verify-authentication`,
			{
				method: "POST",
				headers,
				body: JSON.stringify({
					response: {
						...mockAuthenticationResponse,
						response: {
							...mockAuthenticationResponse.response,
							clientDataJSON: encodeClientData(untrustedPortOrigin),
						},
					},
				}),
			},
		);
		expect(res.status).toBe(400);
		expect(serverMocks.verifyAuthenticationResponse).not.toHaveBeenCalled();
	});

	it("accepts a trusted origin when rpID is implicit under a port-wildcard allowed host", async () => {
		const trustedOrigin = "https://example.com";
		const instance = await getTestInstance({
			plugins: [passkey()],
			baseURL: {
				allowedHosts: ["example.com", "example.com:*"],
				protocol: "https",
			},
			trustedOrigins: [trustedOrigin],
		});
		const headers = new Headers();
		await prepareAuthentication(instance, headers, trustedOrigin);
		headers.set("origin", trustedOrigin);
		headers.set("content-type", "application/json");
		const res = await instance.customFetchImpl(
			`${trustedOrigin}/api/auth/passkey/verify-authentication`,
			{
				method: "POST",
				headers,
				body: JSON.stringify({
					response: {
						...mockAuthenticationResponse,
						response: {
							...mockAuthenticationResponse.response,
							clientDataJSON: encodeClientData(trustedOrigin),
						},
					},
				}),
			},
		);
		expect(res.status).toBe(200);
		const call = serverMocks.verifyAuthenticationResponse.mock.calls[0]![0];
		expect(call.expectedOrigin).toEqual([trustedOrigin]);
	});

	it("accepts an origin whose implicit rpID is not covered by an unrelated port-wildcard allowed host", async () => {
		const origin = "https://example.com";
		const instance = await getTestInstance({
			plugins: [passkey()],
			baseURL: {
				allowedHosts: ["example.com", "other.com:*"],
				protocol: "https",
			},
		});
		const headers = new Headers();
		await prepareAuthentication(instance, headers, origin);
		headers.set("origin", origin);
		headers.set("content-type", "application/json");
		const res = await instance.customFetchImpl(
			`${origin}/api/auth/passkey/verify-authentication`,
			{
				method: "POST",
				headers,
				body: JSON.stringify({
					response: {
						...mockAuthenticationResponse,
						response: {
							...mockAuthenticationResponse.response,
							clientDataJSON: encodeClientData(origin),
						},
					},
				}),
			},
		);
		expect(res.status).toBe(200);
		const call = serverMocks.verifyAuthenticationResponse.mock.calls[0]![0];
		expect(call.expectedOrigin).toEqual([origin]);
	});

	it("accepts a vouched tenant origin for registration", async () => {
		const instance = await createTenantInstance();
		const { headers } = await instance.signInWithTestUser();
		await instance.client.$fetch("/passkey/generate-register-options", {
			method: "GET",
			headers,
			onResponse: instance.cookieSetter(headers),
		});
		serverMocks.verifyRegistrationResponse.mockResolvedValueOnce(
			mockRegistrationVerification,
		);
		headers.set("origin", TENANT_ORIGIN);
		headers.set("content-type", "application/json");
		const res = await instance.customFetchImpl(
			`${TENANT_ORIGIN}/api/auth/passkey/verify-registration`,
			{
				method: "POST",
				headers,
				body: JSON.stringify({
					response: {
						...mockRegistrationResponse,
						response: {
							...mockRegistrationResponse.response,
							clientDataJSON: encodeClientData(TENANT_ORIGIN),
						},
					},
				}),
			},
		);
		expect(res.status).toBe(200);
		const call = serverMocks.verifyRegistrationResponse.mock.calls[0]![0];
		expect(call.expectedOrigin).toEqual([TENANT_ORIGIN]);
	});
});
