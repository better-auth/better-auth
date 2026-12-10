import type { BetterAuthOptions } from "@better-auth/core";
import { getTestInstance } from "better-auth/test";
import { describe, expect, it } from "vitest";
import { createAuthenticator } from "../test/webauthn";
import type { Passkey } from ".";
import { passkey } from ".";

const ORIGIN = "http://localhost:3000";
const secretA = {
	version: 1,
	value: "secret-a-that-is-at-least-32-chars-long",
};
const secretB = {
	version: 2,
	value: "secret-b-that-is-at-least-32-chars-long",
};
const unknownSecret = {
	version: 3,
	value: "secret-c-that-is-at-least-32-chars-long",
};

/** Merge the cookies a response sets into a request `Cookie` header. */
function withCookies(headers: Headers, response: Response) {
	const jar = new Map(
		(headers.get("cookie") ?? "")
			.split("; ")
			.filter(Boolean)
			.map((pair) => [pair.slice(0, pair.indexOf("=")), pair] as const),
	);
	for (const setCookie of response.headers.getSetCookie()) {
		const pair = setCookie.split(";")[0]!;
		jar.set(pair.slice(0, pair.indexOf("=")), pair);
	}
	const merged = new Headers(headers);
	merged.set("cookie", [...jar.values()].join("; "));
	return merged;
}

const errorCode = async (promise: Promise<unknown>) => {
	const error = await promise.then(
		() => null,
		(e: unknown) => e as { body?: { code?: string } },
	);
	return error?.body?.code;
};

/**
 * Instances that share one database: one signs with `secretA`, one has rotated
 * to `secretB` while keeping `secretA`, and one signed with an unrelated
 * secret that `rotated` does not know.
 */
async function setup() {
	const options = {
		baseURL: ORIGIN,
		plugins: [passkey({ stepUp: { enabled: false } })],
	} satisfies BetterAuthOptions;
	const before = await getTestInstance({ ...options, secrets: [secretA] });
	const database = (before.auth.options as BetterAuthOptions).database;
	const rotated = await getTestInstance(
		{ ...options, database, secrets: [secretB, secretA] },
		{ disableTestUser: true },
	);
	const stranger = await getTestInstance(
		{ ...options, database, secrets: [unknownSecret] },
		{ disableTestUser: true },
	);
	const signIn = async (instance: {
		auth: { handler: (request: Request) => Promise<Response> };
	}) => {
		const response = await instance.auth.handler(
			new Request(`${ORIGIN}/api/auth/sign-in/email`, {
				method: "POST",
				headers: { "content-type": "application/json", origin: ORIGIN },
				body: JSON.stringify({
					email: before.testUser.email,
					password: before.testUser.password,
				}),
			}),
		);
		return withCookies(new Headers({ origin: ORIGIN }), response);
	};
	return { before, rotated, stranger, signIn };
}

/**
 * @see https://github.com/better-auth/better-auth/issues/12636
 */
describe("secret rotation for passkey challenge cookies", () => {
	it("accepts a registration challenge cookie an earlier secret signed", async () => {
		const { before, rotated, signIn } = await setup();
		const beforeHeaders = await signIn(before);
		const authenticator = await createAuthenticator("localhost");

		const optionsResponse =
			await before.auth.api.generatePasskeyRegistrationOptions({
				headers: beforeHeaders,
				asResponse: true,
			});
		const { challenge } = await optionsResponse.json();
		const rotatedHeaders = withCookies(beforeHeaders, optionsResponse);

		const created = await rotated.auth.api.verifyPasskeyRegistration({
			headers: rotatedHeaders,
			body: {
				response: authenticator.register(challenge, {
					origin: ORIGIN,
					userVerified: true,
				}),
			},
		});

		expect(created).toMatchObject({ credentialID: authenticator.id });
	});

	it("rejects a registration challenge cookie no configured secret signed", async () => {
		const { before, rotated, stranger, signIn } = await setup();
		const rotatedHeaders = await signIn(rotated);
		const strangerHeaders = await signIn(stranger);
		const authenticator = await createAuthenticator("localhost");

		const optionsResponse =
			await stranger.auth.api.generatePasskeyRegistrationOptions({
				headers: strangerHeaders,
				asResponse: true,
			});
		const { challenge } = await optionsResponse.json();
		const cookie = withCookies(new Headers(), optionsResponse).get("cookie")!;
		rotatedHeaders.set("cookie", `${rotatedHeaders.get("cookie")}; ${cookie}`);

		expect(
			await errorCode(
				rotated.auth.api.verifyPasskeyRegistration({
					headers: rotatedHeaders,
					body: {
						response: authenticator.register(challenge, {
							origin: ORIGIN,
							userVerified: true,
						}),
					},
				}),
			),
		).toBe("CHALLENGE_NOT_FOUND");
		const { adapter } = await before.auth.$context;
		expect(await adapter.findMany<Passkey>({ model: "passkey" })).toEqual([]);
	});

	it("accepts an authentication challenge cookie an earlier secret signed", async () => {
		const { before, rotated, signIn } = await setup();
		const beforeHeaders = await signIn(before);
		const authenticator = await createAuthenticator("localhost");
		const registrationOptions =
			await before.auth.api.generatePasskeyRegistrationOptions({
				headers: beforeHeaders,
				asResponse: true,
			});
		await before.auth.api.verifyPasskeyRegistration({
			headers: withCookies(beforeHeaders, registrationOptions),
			body: {
				response: authenticator.register(
					(await registrationOptions.json()).challenge,
					{ origin: ORIGIN, userVerified: true },
				),
			},
		});

		const optionsResponse =
			await before.auth.api.generatePasskeyAuthenticationOptions({
				headers: new Headers({ origin: ORIGIN }),
				asResponse: true,
			});
		const { challenge } = await optionsResponse.json();
		const response = await rotated.auth.api.verifyPasskeyAuthentication({
			headers: withCookies(new Headers({ origin: ORIGIN }), optionsResponse),
			body: {
				response: await authenticator.assert(challenge, {
					origin: ORIGIN,
					userVerified: true,
				}),
			},
			asResponse: true,
		});

		expect(response.status).toBe(200);
		expect((await response.json()).session).toMatchObject({
			userId: expect.any(String),
		});
	});

	it("rejects an authentication challenge cookie no configured secret signed", async () => {
		const { rotated, stranger } = await setup();
		const authenticator = await createAuthenticator("localhost");

		const optionsResponse =
			await stranger.auth.api.generatePasskeyAuthenticationOptions({
				headers: new Headers({ origin: ORIGIN }),
				asResponse: true,
			});
		const { challenge } = await optionsResponse.json();

		expect(
			await errorCode(
				rotated.auth.api.verifyPasskeyAuthentication({
					headers: withCookies(
						new Headers({ origin: ORIGIN }),
						optionsResponse,
					),
					body: {
						response: await authenticator.assert(challenge, {
							origin: ORIGIN,
							userVerified: true,
						}),
					},
				}),
			),
		).toBe("CHALLENGE_NOT_FOUND");
	});
});
