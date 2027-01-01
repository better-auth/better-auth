import type {
	PublicKeyCredentialCreationOptionsJSON,
	PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/server";
import { SettingsService } from "@simplewebauthn/server";
import { getTestInstance } from "better-auth/test";
import { describe, expect, it, vi } from "vitest";
import { createAuthenticator } from "../test/webauthn";
import { passkey } from ".";

const origin = "http://localhost:3000";

async function registerPasskey(
	algorithm: "ES384" | "ES512",
	supportedAlgorithmIDs?: readonly number[],
) {
	const { client, cookieSetter, db, signInWithTestUser } =
		await getTestInstance({
			plugins: [passkey({ registration: { supportedAlgorithmIDs } })],
		});
	const { headers, user } = await signInWithTestUser();
	headers.set("origin", origin);
	const options = await client.$fetch<PublicKeyCredentialCreationOptionsJSON>(
		"/passkey/generate-register-options",
		{ method: "GET", headers, onResponse: cookieSetter(headers) },
	);
	const authenticator = await createAuthenticator("localhost", algorithm);
	const response = authenticator.register(options.data!.challenge, {
		origin,
		userVerified: true,
	});
	const registration = await client.$fetch("/passkey/verify-registration", {
		method: "POST",
		headers,
		body: { response },
	});
	return {
		authenticator,
		db,
		offered: options.data!.pubKeyCredParams.map(({ alg }) => alg),
		registration,
		user,
	};
}

describe("passkey registration algorithms", () => {
	it("prefers ML-DSA-44 when supported and rejects unoffered ES512 by default", async () => {
		const { offered, registration } = await registerPasskey("ES512");
		expect(offered).toEqual(
			SettingsService.runtimeSupportsPQC()
				? [-48, -8, -7, -257]
				: [-8, -7, -257],
		);
		expect(registration.error).toMatchObject({
			status: 400,
			code: "FAILED_TO_VERIFY_REGISTRATION",
		});
	});

	it("offers the configured algorithms in preference order", async () => {
		const { offered, registration } = await registerPasskey(
			"ES512",
			[-257, -36],
		);
		expect(offered).toEqual([-257, -36]);
		expect(registration.error).toBeNull();
	});

	it("offers explicitly configured ML-DSA algorithms on a supported runtime", async () => {
		vi.spyOn(SettingsService, "runtimeSupportsPQC").mockReturnValue(true);
		const { offered, registration } = await registerPasskey(
			"ES512",
			[-50, -49, -48, -36],
		);
		expect(offered).toEqual([-50, -49, -48, -36]);
		expect(registration.error).toBeNull();
	});

	/**
	 * @see https://github.com/MasterKale/SimpleWebAuthn/blob/01d1a640d5ded4fced0b45a9d806fd0ff44ad244/packages/server/src/services/settingsService.ts
	 */
	it.each([-48, -49, -50])(
		"refuses ML-DSA (%i) when the runtime cannot verify it",
		(id) => {
			vi.spyOn(SettingsService, "runtimeSupportsPQC").mockReturnValue(false);
			expect(() =>
				passkey({ registration: { supportedAlgorithmIDs: [-7, id] } }),
			).toThrow(
				`registration.supportedAlgorithmIDs includes ML-DSA algorithms (${id}) that this runtime cannot verify`,
			);
		},
	);

	/** @see https://www.rfc-editor.org/rfc/rfc9053.html#section-2.1 */
	it.each([
		{
			algorithm: "ES512",
			policy: "the default algorithm policy",
			registrationAlgorithms: [-8, -7, -257, -36],
			supportedAlgorithmIDs: undefined,
		},
		{
			algorithm: "ES512",
			policy: "a narrowed allowlist",
			registrationAlgorithms: [-8, -7, -257, -36],
			supportedAlgorithmIDs: [-8, -7, -257],
		},
		{
			algorithm: "ES384",
			policy: "an ES384-only allowlist",
			registrationAlgorithms: [-35],
			supportedAlgorithmIDs: [-35],
		},
	] as const)(
		"registers $algorithm and signs in under $policy",
		async ({ algorithm, registrationAlgorithms, supportedAlgorithmIDs }) => {
			const { authenticator, db, offered, registration, user } =
				await registerPasskey(algorithm, registrationAlgorithms);
			expect(offered).toEqual(registrationAlgorithms);
			expect(registration.error).toBeNull();

			const { client, cookieSetter, sessionSetter } = await getTestInstance(
				{
					database: () => db,
					plugins: [passkey({ registration: { supportedAlgorithmIDs } })],
				},
				{ disableTestUser: true },
			);
			const headers = new Headers({ origin });
			const options =
				await client.$fetch<PublicKeyCredentialRequestOptionsJSON>(
					"/passkey/generate-authenticate-options",
					{ method: "GET", headers, onResponse: cookieSetter(headers) },
				);
			expect(options.error).toBeNull();
			const response = authenticator.assert(options.data!.challenge, {
				origin,
				userVerified: true,
			});
			const signIn = await client.$fetch("/passkey/verify-authentication", {
				method: "POST",
				headers,
				body: { response },
				onSuccess: sessionSetter(headers),
			});
			expect(signIn.error).toBeNull();

			const session = await client.getSession({ fetchOptions: { headers } });
			expect(session.data?.user.id).toBe(user.id);
			expect(session.data?.session.userId).toBe(user.id);
		},
	);

	it.each([
		["an empty list", []],
		["an algorithm SimpleWebAuthn does not recognize", [-999, -7]],
		["a repeated algorithm", [-7, -7]],
	])("refuses %s when the plugin is created", (_, ids) => {
		expect(() =>
			passkey({ registration: { supportedAlgorithmIDs: ids } }),
		).toThrow("registration.supportedAlgorithmIDs");
	});

	/**
	 * @see https://github.com/MasterKale/SimpleWebAuthn/blob/01d1a640d5ded4fced0b45a9d806fd0ff44ad244/packages/server/src/helpers/iso/isoCrypto/verifyEC2.ts#L49-L55
	 */
	it("refuses ES256K when the plugin is created", () => {
		expect(() =>
			passkey({ registration: { supportedAlgorithmIDs: [-47] } }),
		).toThrow(/registration\.supportedAlgorithmIDs.*unsupported: -47/);
	});

	it("offers only the configured classical algorithms and rejects excluded credentials", async () => {
		vi.spyOn(SettingsService, "runtimeSupportsPQC").mockReturnValue(false);
		const { offered, registration } = await registerPasskey(
			"ES512",
			[-8, -7, -257],
		);
		expect(offered).toEqual([-8, -7, -257]);
		expect(registration.error).toMatchObject({
			status: 400,
			code: "FAILED_TO_VERIFY_REGISTRATION",
		});
	});
});
