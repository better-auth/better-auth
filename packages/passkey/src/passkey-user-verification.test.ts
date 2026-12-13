import { getTestInstance } from "better-auth/test";
import { describe, expect, it } from "vitest";
import { createAuthenticator } from "../test/webauthn";
import type { PasskeyOptions } from ".";
import { passkey } from ".";

const ORIGIN = "http://localhost:3000";

const required = {
	authenticatorSelection: { userVerification: "required" },
} satisfies PasskeyOptions;

async function setup(options?: PasskeyOptions) {
	const { auth, client, cookieSetter, signInWithTestUser } =
		await getTestInstance({
			baseURL: ORIGIN,
			plugins: [passkey(options)],
		});
	const { headers, user } = await signInWithTestUser();
	headers.set("origin", ORIGIN);
	const authenticator = await createAuthenticator("localhost");

	const register = async (
		userVerified: boolean,
		{ withSession = true }: { withSession?: boolean } = {},
	) => {
		const requestHeaders = withSession
			? headers
			: new Headers({ origin: ORIGIN });
		const options = await client.$fetch<{
			challenge: string;
			authenticatorSelection: { userVerification?: string };
		}>("/passkey/generate-register-options", {
			method: "GET",
			headers: requestHeaders,
			onResponse: cookieSetter(requestHeaders),
		});
		const result = await client.$fetch("/passkey/verify-registration", {
			method: "POST",
			headers: requestHeaders,
			body: {
				response: authenticator.register(options.data!.challenge, {
					origin: ORIGIN,
					userVerified,
				}),
			},
		});
		return {
			requested: options.data!.authenticatorSelection.userVerification,
			status: result.error?.status ?? 200,
		};
	};

	const authenticate = async (userVerified: boolean) => {
		const browser = new Headers({ origin: ORIGIN });
		const options = await client.$fetch<{
			challenge: string;
			userVerification: string;
		}>("/passkey/generate-authenticate-options", {
			method: "GET",
			headers: browser,
			onResponse: cookieSetter(browser),
		});
		const result = await client.$fetch("/passkey/verify-authentication", {
			method: "POST",
			headers: browser,
			body: {
				response: await authenticator.assert(options.data!.challenge, {
					origin: ORIGIN,
					userVerified,
				}),
			},
			onSuccess: cookieSetter(browser),
		});
		const session = await auth.api.getSession({ headers: browser });
		return {
			requested: options.data!.userVerification,
			status: result.error?.status ?? 200,
			sessionUser: session?.user.id ?? null,
		};
	};

	return { register, authenticate, user };
}

/**
 * Runs both ceremonies through the real WebAuthn verifier with a software
 * authenticator, so the user verification flag is signed, not mocked.
 *
 * @see https://www.w3.org/TR/webauthn-3/#sctn-verifying-assertion
 */
describe("passkey user verification policy", () => {
	it("requests and enforces user verification at authentication when required", async () => {
		const { register, authenticate } = await setup(required);
		expect((await register(true)).status).toBe(200);

		const result = await authenticate(false);

		expect(result.requested).toBe("required");
		expect(result.status).toBe(400);
		expect(result.sessionUser).toBeNull();
	});

	it("rejects a registration without user verification as a client error when required", async () => {
		const { register } = await setup(required);

		expect(await register(false)).toEqual({
			requested: "required",
			status: 400,
		});
	});

	it("control: accepts a verified assertion when required", async () => {
		const { register, authenticate, user } = await setup(required);
		expect((await register(true)).status).toBe(200);

		const result = await authenticate(true);

		expect(result.status).toBe(200);
		expect(result.sessionUser).toBe(user.id);
	});

	it("control: keeps user verification optional under the default policy", async () => {
		const { register, authenticate, user } = await setup();
		expect(await register(false)).toEqual({
			requested: "preferred",
			status: 200,
		});

		const result = await authenticate(false);

		expect(result.requested).toBe("preferred");
		expect(result.status).toBe(200);
		expect(result.sessionUser).toBe(user.id);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/12851
 */
describe("passkey user verification per ceremony", () => {
	it("requires user verification at registration while sign-in only prefers it", async () => {
		const { register, authenticate, user } = await setup({
			registration: { userVerification: "required" },
			authentication: { userVerification: "preferred" },
		});

		expect(await register(false)).toEqual({
			requested: "required",
			status: 400,
		});
		expect((await register(true)).status).toBe(200);

		const result = await authenticate(false);

		expect(result.requested).toBe("preferred");
		expect(result.status).toBe(200);
		expect(result.sessionUser).toBe(user.id);
	});

	it("requires user verification at sign-in while registration only prefers it", async () => {
		const { register, authenticate, user } = await setup({
			registration: { userVerification: "preferred" },
			authentication: { userVerification: "required" },
		});

		expect(await register(false)).toEqual({
			requested: "preferred",
			status: 200,
		});

		const unverified = await authenticate(false);
		expect(unverified.requested).toBe("required");
		expect(unverified.status).toBe(400);
		expect(unverified.sessionUser).toBeNull();

		const verified = await authenticate(true);
		expect(verified.status).toBe(200);
		expect(verified.sessionUser).toBe(user.id);
	});

	it("overrides authenticatorSelection.userVerification for one ceremony only", async () => {
		const { register, authenticate, user } = await setup({
			...required,
			authentication: { userVerification: "preferred" },
		});

		expect(await register(false)).toEqual({
			requested: "required",
			status: 400,
		});
		expect((await register(true)).status).toBe(200);

		const result = await authenticate(false);

		expect(result.requested).toBe("preferred");
		expect(result.status).toBe(200);
		expect(result.sessionUser).toBe(user.id);
	});

	it("falls back to authenticatorSelection.userVerification at sign-in when only registration is set", async () => {
		const { register, authenticate, user } = await setup({
			...required,
			registration: { userVerification: "preferred" },
		});

		expect(await register(false)).toEqual({
			requested: "preferred",
			status: 200,
		});

		const unverified = await authenticate(false);
		expect(unverified.requested).toBe("required");
		expect(unverified.status).toBe(400);
		expect(unverified.sessionUser).toBeNull();

		const verified = await authenticate(true);
		expect(verified.status).toBe(200);
		expect(verified.sessionUser).toBe(user.id);
	});

	it("enforces registration.userVerification for a registration resolved without a session", async () => {
		const resolved = { id: "" };
		const { register, user } = await setup({
			registration: {
				requireSession: false,
				resolveUser: async () => ({ id: resolved.id, name: "pre-auth" }),
				userVerification: "required",
			},
		});
		resolved.id = user.id;

		expect(await register(false, { withSession: false })).toEqual({
			requested: "required",
			status: 400,
		});
		expect(await register(true, { withSession: false })).toEqual({
			requested: "required",
			status: 200,
		});
	});

	it("requests preferred when authenticatorSelection.userVerification is explicitly undefined", async () => {
		const { register } = await setup({
			authenticatorSelection: { userVerification: undefined },
		});

		expect(await register(false)).toEqual({
			requested: "preferred",
			status: 200,
		});
	});
});
