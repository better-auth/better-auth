import { getTestInstance } from "better-auth/test";
import { describe, expect, it, vi } from "vitest";
import { createAuthenticator } from "../test/webauthn";
import type { PasskeyOptions } from ".";
import { PASSKEY_ERROR_CODES, passkey } from ".";

const EXTENSION_ID = "abcdefghijklmnopabcdefghijklmnop";
const EXTENSION_ORIGIN = `chrome-extension://${EXTENSION_ID}`;
const WEB_ORIGIN = "http://localhost:3000";

const errorCode = (error: unknown) =>
	error && typeof error === "object" && "code" in error
		? error.code
		: undefined;

/**
 * Runs both ceremonies through the real WebAuthn verifier with a software
 * authenticator that hashes `signedRPID` into its authenticator data, so the
 * RP ID hash check is exercised rather than mocked.
 */
async function setup(
	options: PasskeyOptions,
	{
		coreOriginCheck,
	}: {
		/** Runs core's origin check, which tests skip by default. */
		coreOriginCheck?: { trustedOrigins: string[] };
	} = {},
) {
	const { auth, client, cookieSetter, signInWithTestUser } =
		await getTestInstance({
			baseURL: WEB_ORIGIN,
			...(coreOriginCheck && {
				trustedOrigins: coreOriginCheck.trustedOrigins,
				advanced: { disableOriginCheck: false },
			}),
			plugins: [
				passkey({ origin: [WEB_ORIGIN, EXTENSION_ORIGIN], ...options }),
			],
		});
	const { headers, user } = await signInWithTestUser();

	type Ceremony = {
		origin: string;
		/** The RP ID the authenticator hashes into its data. */
		signedRPID?: string;
		/** Headers sent only with the options request. */
		optionsHeaders?: Record<string, string>;
		/** Headers sent only with the verify request. */
		verifyHeaders?: Record<string, string>;
		/** Runs between the options and verify requests. */
		beforeVerify?: () => Promise<void>;
	};
	const withHeaders = (base: Headers, extra?: Record<string, string>) => {
		const next = new Headers(base);
		for (const [name, value] of Object.entries(extra ?? {})) {
			next.set(name, value);
		}
		return next;
	};

	const register = async (ceremony: Ceremony & { signedRPID: string }) => {
		const authenticator = await createAuthenticator(ceremony.signedRPID);
		const sessionHeaders = new Headers(headers);
		sessionHeaders.set("origin", ceremony.origin);
		const options = await client.$fetch<{
			challenge: string;
			rp: { id: string };
		}>("/passkey/generate-register-options", {
			method: "GET",
			headers: withHeaders(sessionHeaders, ceremony.optionsHeaders),
			onResponse: cookieSetter(sessionHeaders),
		});
		if (!options.data) {
			return {
				authenticator,
				status: options.error.status,
				message: options.error.message,
			};
		}
		await ceremony.beforeVerify?.();
		const result = await client.$fetch("/passkey/verify-registration", {
			method: "POST",
			headers: withHeaders(sessionHeaders, ceremony.verifyHeaders),
			body: {
				response: authenticator.register(options.data.challenge, {
					origin: ceremony.origin,
					userVerified: true,
				}),
			},
		});
		return {
			authenticator,
			issuedRPID: options.data.rp.id,
			status: result.error?.status ?? 200,
			code: errorCode(result.error),
		};
	};

	const authenticate = async (
		authenticator: Awaited<ReturnType<typeof createAuthenticator>>,
		ceremony: Ceremony,
	) => {
		const browser = new Headers({ origin: ceremony.origin });
		const options = await client.$fetch<{ challenge: string; rpId: string }>(
			"/passkey/generate-authenticate-options",
			{
				method: "GET",
				headers: withHeaders(browser, ceremony.optionsHeaders),
				onResponse: cookieSetter(browser),
			},
		);
		if (!options.data) {
			return { status: options.error.status, message: options.error.message };
		}
		const result = await client.$fetch("/passkey/verify-authentication", {
			method: "POST",
			headers: withHeaders(browser, ceremony.verifyHeaders),
			body: {
				response: authenticator.assert(options.data.challenge, {
					origin: ceremony.origin,
					userVerified: true,
					rpID: ceremony.signedRPID,
				}),
			},
			onSuccess: cookieSetter(browser),
		});
		const session = await auth.api.getSession({ headers: browser });
		return {
			issuedRPID: options.data.rpId,
			status: result.error?.status ?? 200,
			code: errorCode(result.error),
			sessionUser: session?.user.id ?? null,
		};
	};

	return { auth, register, authenticate, user };
}

describe("passkey expectedRPID", () => {
	/**
	 * Chrome only accepts the bare extension ID as `rp.id`, but its
	 * authenticator data carries the hash of `chrome-extension://<id>`.
	 *
	 * @see https://github.com/better-auth/better-auth/issues/11421
	 */
	it("registers and signs in from a Chrome extension page", async () => {
		const { register, authenticate, user } = await setup({
			rpID: EXTENSION_ID,
			expectedRPID: EXTENSION_ORIGIN,
		});

		const registration = await register({
			origin: EXTENSION_ORIGIN,
			signedRPID: EXTENSION_ORIGIN,
		});
		expect(registration.issuedRPID).toBe(EXTENSION_ID);
		expect(registration.status).toBe(200);

		const result = await authenticate(registration.authenticator, {
			origin: EXTENSION_ORIGIN,
		});
		expect(result.issuedRPID).toBe(EXTENSION_ID);
		expect(result.status).toBe(200);
		expect(result.sessionUser).toBe(user.id);
	});

	it("registers and signs in from a Chrome extension page listed in trustedOrigins", async () => {
		const { register, authenticate, user } = await setup(
			{ rpID: EXTENSION_ID, expectedRPID: EXTENSION_ORIGIN, origin: null },
			{ coreOriginCheck: { trustedOrigins: [EXTENSION_ORIGIN] } },
		);

		const registration = await register({
			origin: EXTENSION_ORIGIN,
			signedRPID: EXTENSION_ORIGIN,
		});
		expect(registration.status).toBe(200);

		const result = await authenticate(registration.authenticator, {
			origin: EXTENSION_ORIGIN,
		});
		expect(result.status).toBe(200);
		expect(result.sessionUser).toBe(user.id);
	});

	it("control: core rejects the extension's verify request when only the passkey origin option lists it", async () => {
		const { register } = await setup(
			{
				rpID: EXTENSION_ID,
				expectedRPID: EXTENSION_ORIGIN,
				origin: EXTENSION_ORIGIN,
			},
			{ coreOriginCheck: { trustedOrigins: [] } },
		);

		expect(
			await register({
				origin: EXTENSION_ORIGIN,
				signedRPID: EXTENSION_ORIGIN,
			}),
		).toMatchObject({ status: 403, code: "INVALID_ORIGIN" });
	});

	it("accepts a response bound to any RP ID in the list", async () => {
		const { register, authenticate, user } = await setup({
			expectedRPID: [EXTENSION_ORIGIN, "localhost"],
		});

		const extension = await register({
			origin: EXTENSION_ORIGIN,
			signedRPID: EXTENSION_ORIGIN,
		});
		expect(extension.status).toBe(200);
		const web = await register({ origin: WEB_ORIGIN, signedRPID: "localhost" });
		expect(web.status).toBe(200);

		const result = await authenticate(extension.authenticator, {
			origin: WEB_ORIGIN,
		});
		expect(result.status).toBe(200);
		expect(result.sessionUser).toBe(user.id);
	});

	it("rejects a response bound to an RP ID outside the list", async () => {
		const { register, authenticate } = await setup({
			expectedRPID: [EXTENSION_ORIGIN, "localhost"],
		});

		expect(
			await register({ origin: WEB_ORIGIN, signedRPID: "example.com" }),
		).toMatchObject({ status: 400, code: "FAILED_TO_VERIFY_REGISTRATION" });

		const registered = await register({
			origin: WEB_ORIGIN,
			signedRPID: "localhost",
		});
		expect(registered.status).toBe(200);
		const result = await authenticate(registered.authenticator, {
			origin: WEB_ORIGIN,
			signedRPID: "example.com",
		});
		expect(result).toMatchObject({
			status: 400,
			code: "AUTHENTICATION_FAILED",
		});
		expect(result.sessionUser).toBeNull();
	});

	it("control: verifies against rpID when expectedRPID is unset", async () => {
		const { register } = await setup({ rpID: EXTENSION_ID });

		expect(
			await register({
				origin: EXTENSION_ORIGIN,
				signedRPID: EXTENSION_ORIGIN,
			}),
		).toMatchObject({ status: 400, code: "FAILED_TO_VERIFY_REGISTRATION" });
		expect(
			(await register({ origin: EXTENSION_ORIGIN, signedRPID: EXTENSION_ID }))
				.status,
		).toBe(200);
	});

	it.for([
		{ label: "an empty string", expectedRPID: "" },
		{ label: "an empty list", expectedRPID: [] },
		{ label: "a list with an empty entry", expectedRPID: ["localhost", ""] },
		{ label: "a whitespace-only string", expectedRPID: "  " },
		{
			label: "a list with a whitespace-only entry",
			expectedRPID: ["localhost", " "],
		},
	])(
		"throws at plugin creation for $label",
		({ expectedRPID }: { expectedRPID: string | string[] }) => {
			expect(() => passkey({ expectedRPID })).toThrow(/expectedRPID/);
		},
	);
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11421
 */
describe("passkey rpID function", () => {
	const extension = { "x-passkey-client": "extension" };
	const multiRP = {
		rpID: ({ ctx }) =>
			ctx.headers?.get("x-passkey-client") === "extension"
				? EXTENSION_ID
				: "localhost",
		expectedRPID: ({ rpID }) =>
			rpID === EXTENSION_ID ? EXTENSION_ORIGIN : rpID,
		allowedRPIDs: ["localhost", EXTENSION_ID, EXTENSION_ORIGIN],
	} satisfies PasskeyOptions;

	/**
	 * With a dynamic `baseURL`, the default RP ID follows the request host, so
	 * the verify request alone would name a different RP ID.
	 */
	it("passes the RP ID issued with the options to expectedRPID when rpID is unset", async () => {
		const issuedOrigin = "http://a.localhost:3000";
		const verifyOrigin = "http://b.localhost:3000";
		const expectedRPID = vi.fn(({ rpID }: { rpID: string }) => rpID);
		const { customFetchImpl, cookieSetter, signInWithTestUser } =
			await getTestInstance({
				baseURL: {
					allowedHosts: [
						"localhost:3000",
						"a.localhost:3000",
						"b.localhost:3000",
					],
					protocol: "http",
				},
				trustedOrigins: [issuedOrigin],
				plugins: [
					passkey({
						expectedRPID,
						allowedRPIDs: ["a.localhost", "b.localhost"],
					}),
				],
			});
		const { headers } = await signInWithTestUser();
		const authenticator = await createAuthenticator("a.localhost");

		headers.set("origin", issuedOrigin);
		const optionsResponse = await customFetchImpl(
			`${issuedOrigin}/api/auth/passkey/generate-register-options`,
			{ headers },
		);
		cookieSetter(headers)({ response: optionsResponse });
		const options = (await optionsResponse.json()) as {
			challenge: string;
			rp: { id: string };
		};
		expect(options.rp.id).toBe("a.localhost");

		headers.set("content-type", "application/json");
		const verifyResponse = await customFetchImpl(
			`${verifyOrigin}/api/auth/passkey/verify-registration`,
			{
				method: "POST",
				headers,
				body: JSON.stringify({
					response: authenticator.register(options.challenge, {
						origin: issuedOrigin,
						userVerified: true,
					}),
				}),
			},
		);

		expect(expectedRPID).toHaveBeenCalledWith({ rpID: "a.localhost" });
		expect(verifyResponse.status).toBe(200);
	});

	it("serves a Chrome extension and a website from one server", async () => {
		const { register, authenticate, user } = await setup(multiRP);

		const fromExtension = await register({
			origin: EXTENSION_ORIGIN,
			signedRPID: EXTENSION_ORIGIN,
			optionsHeaders: extension,
		});
		expect(fromExtension.issuedRPID).toBe(EXTENSION_ID);
		expect(fromExtension.status).toBe(200);

		const fromWeb = await register({
			origin: WEB_ORIGIN,
			signedRPID: "localhost",
		});
		expect(fromWeb.issuedRPID).toBe("localhost");
		expect(fromWeb.status).toBe(200);

		// Only the options request names the client, as an extension page
		// that sets the header for that request alone would.
		const result = await authenticate(fromExtension.authenticator, {
			origin: EXTENSION_ORIGIN,
			optionsHeaders: extension,
		});
		expect(result.issuedRPID).toBe(EXTENSION_ID);
		expect(result.status).toBe(200);
		expect(result.sessionUser).toBe(user.id);
	});

	it("verifies against the RP ID issued with the challenge, not one the verify request selects", async () => {
		const { register, authenticate } = await setup(multiRP);
		const registered = await register({
			origin: EXTENSION_ORIGIN,
			signedRPID: EXTENSION_ORIGIN,
			optionsHeaders: extension,
		});
		expect(registered.status).toBe(200);

		const switched = await register({
			origin: EXTENSION_ORIGIN,
			signedRPID: EXTENSION_ORIGIN,
			verifyHeaders: extension,
		});
		expect(switched.issuedRPID).toBe("localhost");
		expect(switched.status).toBe(400);

		const result = await authenticate(registered.authenticator, {
			origin: EXTENSION_ORIGIN,
			verifyHeaders: extension,
		});
		expect(result.issuedRPID).toBe("localhost");
		expect(result.status).toBe(400);
		expect(result.sessionUser).toBeNull();
	});

	it.for([
		{ label: "rpID", options: multiRP },
		{
			label: "expectedRPID",
			options: {
				expectedRPID: ({ rpID }) => rpID,
				allowedRPIDs: ["localhost"],
			},
		},
	] satisfies { label: string; options: PasskeyOptions }[])(
		"rejects a challenge stored without an RP ID once $label is a function",
		async ({ options }) => {
			const { auth, register } = await setup(options);
			// A challenge issued under a static `rpID` carries no stored RP ID.
			const dropStoredRPID = async () => {
				const ctx = await auth.$context;
				const rows = await ctx.adapter.findMany<{ id: string; value: string }>({
					model: "verification",
				});
				for (const row of rows.filter((r) => r.value.includes("rpID"))) {
					await ctx.adapter.update({
						model: "verification",
						where: [{ field: "id", value: row.id }],
						update: {
							value: JSON.stringify({
								...JSON.parse(row.value),
								rpID: undefined,
							}),
						},
					});
				}
			};

			const result = await register({
				origin: WEB_ORIGIN,
				signedRPID: "localhost",
				beforeVerify: dropStoredRPID,
			});
			expect(result.issuedRPID).toBe("localhost");
			expect(result).toMatchObject({
				status: 400,
				code: "FAILED_TO_VERIFY_REGISTRATION",
			});
		},
	);

	it("rejects a stored RP ID that allowedRPIDs no longer lists", async () => {
		const allowedRPIDs = ["localhost", EXTENSION_ID, EXTENSION_ORIGIN];
		const { register } = await setup({ ...multiRP, allowedRPIDs });

		const result = await register({
			origin: EXTENSION_ORIGIN,
			signedRPID: EXTENSION_ORIGIN,
			optionsHeaders: extension,
			beforeVerify: async () => {
				allowedRPIDs.splice(allowedRPIDs.indexOf(EXTENSION_ID), 1);
			},
		});
		expect(result.issuedRPID).toBe(EXTENSION_ID);
		expect(result.status).toBe(400);
	});

	it.for([
		{ label: "an RP ID outside allowedRPIDs", requested: "evil.example" },
		{ label: "an empty RP ID", requested: "" },
	])(
		"rejects options when the function returns $label",
		async ({ requested }) => {
			const { register, authenticate } = await setup({
				rpID: ({ ctx }) => ctx.headers?.get("x-rp-id") ?? "localhost",
				allowedRPIDs: ["localhost"],
			});
			const optionsHeaders = { "x-rp-id": requested };

			expect(
				await register({
					origin: WEB_ORIGIN,
					signedRPID: requested,
					optionsHeaders,
				}),
			).toMatchObject({
				status: 400,
				message: PASSKEY_ERROR_CODES.RP_ID_NOT_ALLOWED.message,
			});
			const registered = await register({
				origin: WEB_ORIGIN,
				signedRPID: "localhost",
			});
			expect(registered.status).toBe(200);
			expect(
				await authenticate(registered.authenticator, {
					origin: WEB_ORIGIN,
					optionsHeaders,
				}),
			).toMatchObject({
				status: 400,
				message: PASSKEY_ERROR_CODES.RP_ID_NOT_ALLOWED.message,
			});
		},
	);

	it.for([
		{ label: "an RP ID outside allowedRPIDs", returned: "example.com" },
		{ label: "an empty list", returned: [] },
		// A caller without type checking can return nothing.
		{ label: "undefined", returned: undefined as unknown as string },
	])(
		"rejects verification when expectedRPID returns $label",
		async ({ returned }: { returned: string | string[] }) => {
			const { register } = await setup({
				rpID: "localhost",
				expectedRPID: () => returned,
				allowedRPIDs: ["localhost"],
			});

			const result = await register({
				origin: WEB_ORIGIN,
				signedRPID: "example.com",
			});
			expect(result.issuedRPID).toBe("localhost");
			expect(result).toMatchObject({
				status: 400,
				code: "FAILED_TO_VERIFY_REGISTRATION",
			});
		},
	);

	it.for([
		{
			label: "an rpID function without allowedRPIDs",
			options: { rpID: () => "localhost" },
		},
		{
			label: "an expectedRPID function without allowedRPIDs",
			options: { expectedRPID: () => "localhost" },
		},
		{
			label: "an empty allowedRPIDs",
			options: { rpID: () => "localhost", allowedRPIDs: [] },
		},
		{
			label: "an empty allowedRPIDs entry",
			options: { rpID: () => "localhost", allowedRPIDs: ["localhost", ""] },
		},
	] satisfies { label: string; options: PasskeyOptions }[])(
		"throws at plugin creation for $label",
		({ options }) => {
			expect(() => passkey(options)).toThrow(/allowedRPIDs/);
		},
	);
});
