import { getTestInstance } from "better-auth/test";
import { describe, expect, it } from "vitest";
import { createAuthenticator } from "../test/webauthn";
import type { PasskeyOptions } from ".";
import { passkey } from ".";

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

	const register = async (origin: string, signedRPID: string) => {
		const authenticator = await createAuthenticator(signedRPID);
		const sessionHeaders = new Headers(headers);
		sessionHeaders.set("origin", origin);
		const options = await client.$fetch<{
			challenge: string;
			rp: { id: string };
		}>("/passkey/generate-register-options", {
			method: "GET",
			headers: sessionHeaders,
			onResponse: cookieSetter(sessionHeaders),
		});
		const result = await client.$fetch("/passkey/verify-registration", {
			method: "POST",
			headers: sessionHeaders,
			body: {
				response: authenticator.register(options.data!.challenge, {
					origin,
					userVerified: true,
				}),
			},
		});
		return {
			authenticator,
			issuedRPID: options.data!.rp.id,
			status: result.error?.status ?? 200,
			code: errorCode(result.error),
		};
	};

	const authenticate = async (
		authenticator: Awaited<ReturnType<typeof createAuthenticator>>,
		origin: string,
		signedRPID?: string,
	) => {
		const browser = new Headers({ origin });
		const options = await client.$fetch<{ challenge: string; rpId: string }>(
			"/passkey/generate-authenticate-options",
			{
				method: "GET",
				headers: browser,
				onResponse: cookieSetter(browser),
			},
		);
		const result = await client.$fetch("/passkey/verify-authentication", {
			method: "POST",
			headers: browser,
			body: {
				response: authenticator.assert(options.data!.challenge, {
					origin,
					userVerified: true,
					rpID: signedRPID,
				}),
			},
			onSuccess: cookieSetter(browser),
		});
		const session = await auth.api.getSession({ headers: browser });
		return {
			issuedRPID: options.data!.rpId,
			status: result.error?.status ?? 200,
			code: errorCode(result.error),
			sessionUser: session?.user.id ?? null,
		};
	};

	return { register, authenticate, user };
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

		const registration = await register(EXTENSION_ORIGIN, EXTENSION_ORIGIN);
		expect(registration.issuedRPID).toBe(EXTENSION_ID);
		expect(registration.status).toBe(200);

		const result = await authenticate(
			registration.authenticator,
			EXTENSION_ORIGIN,
		);
		expect(result.issuedRPID).toBe(EXTENSION_ID);
		expect(result.status).toBe(200);
		expect(result.sessionUser).toBe(user.id);
	});

	it("registers and signs in from a Chrome extension page listed in trustedOrigins", async () => {
		const { register, authenticate, user } = await setup(
			{ rpID: EXTENSION_ID, expectedRPID: EXTENSION_ORIGIN, origin: null },
			{ coreOriginCheck: { trustedOrigins: [EXTENSION_ORIGIN] } },
		);

		const registration = await register(EXTENSION_ORIGIN, EXTENSION_ORIGIN);
		expect(registration.status).toBe(200);

		const result = await authenticate(
			registration.authenticator,
			EXTENSION_ORIGIN,
		);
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

		expect(await register(EXTENSION_ORIGIN, EXTENSION_ORIGIN)).toMatchObject({
			status: 403,
			code: "INVALID_ORIGIN",
		});
	});

	it("accepts a response bound to any RP ID in the list", async () => {
		const { register, authenticate, user } = await setup({
			expectedRPID: [EXTENSION_ORIGIN, "localhost"],
		});

		const extension = await register(EXTENSION_ORIGIN, EXTENSION_ORIGIN);
		expect(extension.status).toBe(200);
		const web = await register(WEB_ORIGIN, "localhost");
		expect(web.status).toBe(200);

		const result = await authenticate(extension.authenticator, WEB_ORIGIN);
		expect(result.status).toBe(200);
		expect(result.sessionUser).toBe(user.id);
	});

	it("rejects a response bound to an RP ID outside the list", async () => {
		const { register, authenticate } = await setup({
			expectedRPID: [EXTENSION_ORIGIN, "localhost"],
		});

		expect(await register(WEB_ORIGIN, "example.com")).toMatchObject({
			status: 400,
			code: "FAILED_TO_VERIFY_REGISTRATION",
		});

		const registered = await register(WEB_ORIGIN, "localhost");
		expect(registered.status).toBe(200);
		const result = await authenticate(
			registered.authenticator,
			WEB_ORIGIN,
			"example.com",
		);
		expect(result).toMatchObject({
			status: 400,
			code: "AUTHENTICATION_FAILED",
		});
		expect(result.sessionUser).toBeNull();
	});

	it("control: verifies against rpID when expectedRPID is unset", async () => {
		const { register } = await setup({ rpID: EXTENSION_ID });

		expect(await register(EXTENSION_ORIGIN, EXTENSION_ORIGIN)).toMatchObject({
			status: 400,
			code: "FAILED_TO_VERIFY_REGISTRATION",
		});
		expect((await register(EXTENSION_ORIGIN, EXTENSION_ID)).status).toBe(200);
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
