import type { AuthContext } from "@better-auth/core";
import { getTestInstance } from "better-auth/test";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { createAuthenticator } from "../test/webauthn";
import type { DynamicPasskeyOptions, PasskeyOptions } from ".";
import { PASSKEY_ERROR_CODES, passkey } from ".";
import type { passkeyClient } from "./client";
import type { PasskeyPluginOptions } from "./types";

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
	options: PasskeyPluginOptions,
	{
		coreOriginCheck,
		log,
	}: {
		/** Runs core's origin check, which tests skip by default. */
		coreOriginCheck?: { trustedOrigins: string[] };
		/** Receives what Better Auth logs. */
		log?: (level: string, message: string) => void;
	} = {},
) {
	const { auth, client, cookieSetter, signInWithTestUser } =
		await getTestInstance({
			baseURL: WEB_ORIGIN,
			...(coreOriginCheck && {
				trustedOrigins: coreOriginCheck.trustedOrigins,
				advanced: { disableOriginCheck: false },
			}),
			...(log && { logger: { log } }),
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
		// A caller without type checking can pass a function.
		{
			label: "a function",
			expectedRPID: (() => "localhost") as unknown as string,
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
	const rpIDPerClient = {
		rpID: ({ ctx }) =>
			ctx.headers?.get("x-passkey-client") === "extension"
				? EXTENSION_ID
				: "localhost",
		allowedRPIDs: ["localhost", EXTENSION_ID],
	} satisfies DynamicPasskeyOptions;

	it("serves a Chrome extension and a website from one server", async () => {
		const { register, authenticate, user } = await setup(
			{
				...rpIDPerClient,
				expectedRPID: ["localhost", EXTENSION_ORIGIN],
				origin: null,
			},
			{ coreOriginCheck: { trustedOrigins: [EXTENSION_ORIGIN] } },
		);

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
		expect(
			await authenticate(fromExtension.authenticator, {
				origin: EXTENSION_ORIGIN,
				optionsHeaders: extension,
			}),
		).toMatchObject({
			issuedRPID: EXTENSION_ID,
			status: 200,
			sessionUser: user.id,
		});
		expect(
			await authenticate(fromWeb.authenticator, { origin: WEB_ORIGIN }),
		).toMatchObject({
			issuedRPID: "localhost",
			status: 200,
			sessionUser: user.id,
		});
	});

	it("verifies against the RP ID chosen for the options, not one the verify request selects", async () => {
		const { register, authenticate } = await setup(rpIDPerClient);

		expect(
			await register({
				origin: EXTENSION_ORIGIN,
				signedRPID: EXTENSION_ID,
				verifyHeaders: extension,
			}),
		).toMatchObject({
			issuedRPID: "localhost",
			status: 400,
			code: "FAILED_TO_VERIFY_REGISTRATION",
		});

		const registered = await register({
			origin: WEB_ORIGIN,
			signedRPID: "localhost",
			verifyHeaders: extension,
		});
		expect(registered.status).toBe(200);

		const result = await authenticate(registered.authenticator, {
			origin: EXTENSION_ORIGIN,
			signedRPID: EXTENSION_ID,
			verifyHeaders: extension,
		});
		expect(result).toMatchObject({
			issuedRPID: "localhost",
			status: 400,
			code: "AUTHENTICATION_FAILED",
		});
		expect(result.sessionUser).toBeNull();
	});

	it("rejects and logs a challenge stored without an RP ID", async () => {
		const log = vi.fn();
		const { auth, register } = await setup(rpIDPerClient, { log });
		// A challenge issued before `rpID` became a function has no stored RP ID.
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
		expect(result).toMatchObject({
			issuedRPID: "localhost",
			status: 400,
			code: "RP_ID_NOT_ALLOWED",
		});
		expect(log).toHaveBeenCalledWith(
			"error",
			PASSKEY_ERROR_CODES.RP_ID_NOT_ALLOWED.message,
		);
	});

	it("rejects and logs a stored RP ID that allowedRPIDs no longer lists", async () => {
		const log = vi.fn();
		const allowedRPIDs = ["localhost", EXTENSION_ID];
		const { register } = await setup(
			{ ...rpIDPerClient, allowedRPIDs },
			{ log },
		);

		const result = await register({
			origin: EXTENSION_ORIGIN,
			signedRPID: EXTENSION_ID,
			optionsHeaders: extension,
			beforeVerify: async () => {
				allowedRPIDs.splice(allowedRPIDs.indexOf(EXTENSION_ID), 1);
			},
		});
		expect(result).toMatchObject({
			issuedRPID: EXTENSION_ID,
			status: 400,
			code: "RP_ID_NOT_ALLOWED",
		});
		expect(log).toHaveBeenCalledWith(
			"error",
			PASSKEY_ERROR_CODES.RP_ID_NOT_ALLOWED.message,
		);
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

	// The first three also fail type checking; the runtime check covers
	// JavaScript callers and lists loaded at runtime.
	it.for([
		{
			label: "an rpID function without allowedRPIDs",
			// @ts-expect-error
			create: () => passkey({ rpID: () => "localhost" }),
		},
		{
			label: "allowedRPIDs without an rpID",
			// @ts-expect-error
			create: () => passkey({ allowedRPIDs: ["localhost"] }),
		},
		{
			label: "allowedRPIDs with a static rpID",
			// @ts-expect-error
			create: () => passkey({ rpID: "localhost", allowedRPIDs: ["localhost"] }),
		},
		{
			label: "an empty allowedRPIDs",
			create: () => passkey({ rpID: () => "localhost", allowedRPIDs: [] }),
		},
		{
			label: "an empty allowedRPIDs entry",
			create: () =>
				passkey({ rpID: () => "localhost", allowedRPIDs: ["localhost", ""] }),
		},
	])("throws at plugin creation for $label", ({ create }) => {
		expect(create).toThrow(/allowedRPIDs/);
	});

	it("keeps PasskeyOptions a static configuration that reads rpID as a string", () => {
		const options: PasskeyOptions = { rpID: "localhost" };
		const getRelyingParty = (settings: PasskeyOptions): string =>
			settings.rpID ?? "example.test";
		expectTypeOf<PasskeyOptions["rpID"]>().toEqualTypeOf<string | undefined>();
		type Server = ReturnType<typeof passkey>;
		type InferredServer = ReturnType<
			typeof passkeyClient
		>["$InferServerPlugin"];
		expectTypeOf<Server["options"]>().toEqualTypeOf<
			PasskeyOptions | undefined
		>();
		expectTypeOf<InferredServer["options"]>().toEqualTypeOf<
			Server["options"]
		>();
		expect(getRelyingParty(options)).toBe("localhost");
		const withList = { ...options, allowedRPIDs: ["localhost"] };
		expectTypeOf(withList).not.toExtend<PasskeyOptions>();
		const configured = passkey(options);
		expect(configured.options).toBe(options);
		expectTypeOf(configured.options?.rpID).toEqualTypeOf<string | undefined>();
		expectTypeOf(passkey().options?.rpID).toEqualTypeOf<string | undefined>();

		const plugin = passkey(rpIDPerClient);
		expectTypeOf(plugin.options).toEqualTypeOf<DynamicPasskeyOptions>();
		expect(plugin.options?.rpID).toBe(rpIDPerClient.rpID);
		expectTypeOf(plugin.options.rpID).toBeFunction();
	});

	it("preserves the configured RP ID type through getPlugin", async () => {
		const { auth } = await getTestInstance({
			plugins: [passkey({ rpID: "localhost" })],
		});
		const context = await auth.$context;
		const fixed = context.getPlugin("passkey")?.options?.rpID;
		expectTypeOf(fixed).toEqualTypeOf<string | undefined>();
		expect(fixed).toBe("localhost");

		const { auth: dynamicAuth } = await getTestInstance({
			plugins: [passkey(rpIDPerClient)],
		});
		const dynamic = (await dynamicAuth.$context).getPlugin("passkey")?.options
			?.rpID;
		expectTypeOf(dynamic).toEqualTypeOf<
			DynamicPasskeyOptions["rpID"] | undefined
		>();
		expect(dynamic).toBe(rpIDPerClient.rpID);

		const read = (ctx: AuthContext) => ctx.getPlugin("passkey")?.options?.rpID;
		expectTypeOf(read).returns.toEqualTypeOf<
			string | DynamicPasskeyOptions["rpID"] | undefined
		>();
	});
});
