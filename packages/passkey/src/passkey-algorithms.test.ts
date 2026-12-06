import type {
	PublicKeyCredentialCreationOptionsJSON,
	PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/server";
import { getTestInstance } from "better-auth/test";
import { describe, expect, it } from "vitest";
import { createAuthenticator } from "../test/webauthn";
import { passkey } from ".";

const origin = "http://localhost:3000";

async function registerES512(supportedAlgorithmIDs?: readonly number[]) {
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
	const authenticator = await createAuthenticator("localhost", "ES512");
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
	it("offers the default algorithms and still accepts ES512 by default", async () => {
		const { offered, registration } = await registerES512();
		expect(offered).toEqual([-8, -7, -257]);
		expect(registration.error).toBeNull();
	});

	it("offers the configured algorithms in preference order", async () => {
		const { offered, registration } = await registerES512([-257, -36]);
		expect(offered).toEqual([-257, -36]);
		expect(registration.error).toBeNull();
	});

	it("signs in with an existing ES512 passkey after narrowing the allowlist", async () => {
		const { authenticator, db, registration, user } = await registerES512([
			-8, -7, -257, -36,
		]);
		expect(registration.error).toBeNull();

		const { client, cookieSetter, sessionSetter } = await getTestInstance(
			{
				database: () => db,
				plugins: [
					passkey({ registration: { supportedAlgorithmIDs: [-8, -7, -257] } }),
				],
			},
			{ disableTestUser: true },
		);
		const headers = new Headers({ origin });
		const options = await client.$fetch<PublicKeyCredentialRequestOptionsJSON>(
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
	});

	it.each([
		["an empty list", []],
		["an algorithm SimpleWebAuthn cannot verify", [-48, -7]],
		["a repeated algorithm", [-7, -7]],
	])("refuses %s when the plugin is created", (_, ids) => {
		expect(() =>
			passkey({ registration: { supportedAlgorithmIDs: ids } }),
		).toThrow("registration.supportedAlgorithmIDs");
	});

	it("rejects a credential whose algorithm is excluded", async () => {
		const { registration } = await registerES512([-8, -7, -257]);
		expect(registration.error).toMatchObject({
			status: 400,
			code: "FAILED_TO_VERIFY_REGISTRATION",
		});
	});
});
