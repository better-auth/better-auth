import type { BetterAuthOptions } from "@better-auth/core";
import { makeSignature } from "better-auth/crypto";
import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import { describe, expect, it } from "vitest";
import { oauthProvider } from "./oauth";

const baseURL = "http://localhost:3000";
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

const plugins = () => [
	jwt(),
	oauthProvider({ loginPage: "/login", consentPage: "/consent" }),
];

/** Read a cookie a response set, as `[name, value]` with the signature kept. */
function readSetCookie(response: Response, suffix: string) {
	const setCookie = response.headers
		.getSetCookie()
		.map((cookie) => cookie.split(";")[0]!)
		.find((cookie) => cookie.split("=")[0]!.endsWith(suffix));
	if (!setCookie) throw new Error(`no ${suffix} cookie was set`);
	const name = setCookie.slice(0, setCookie.indexOf("="));
	const raw = decodeURIComponent(setCookie.slice(name.length + 1));
	return { name, payload: raw.slice(0, raw.lastIndexOf(".")) };
}

async function signedCookie(
	cookie: { name: string; payload: string },
	secret: string,
) {
	const signature = await makeSignature(cookie.payload, secret);
	return `${cookie.name}=${encodeURIComponent(`${cookie.payload}.${signature}`)}`;
}

/**
 * One instance signs with `secretA` and one has rotated to `secretB` while
 * keeping `secretA`. They share a database.
 */
async function setup() {
	const before = await getTestInstance({
		baseURL,
		plugins: plugins(),
		secrets: [secretA],
	});
	const rotated = await getTestInstance(
		{
			baseURL,
			database: (before.auth.options as BetterAuthOptions).database,
			plugins: plugins(),
			secrets: [secretB, secretA],
		},
		{ disableTestUser: true },
	);
	const signIn = await before.auth.api.signInEmail({
		body: {
			email: before.testUser.email,
			password: before.testUser.password,
		},
		asResponse: true,
	});
	const session = readSetCookie(signIn, "session_token");
	const endSession = await before.auth.handler(
		new Request(`${baseURL}/api/auth/oauth2/end-session`, {
			headers: {
				accept: "text/html",
				cookie: await signedCookie(session, secretA.value),
			},
		}),
	);
	expect(await endSession.text()).toContain("data-oidc-logout-confirmation");
	const confirmation = readSetCookie(endSession, "oauth_logout_confirmation");

	const confirm = (cookies: string[]) =>
		rotated.auth.handler(
			new Request(`${baseURL}/api/auth/oauth2/end-session/confirm`, {
				method: "POST",
				headers: {
					accept: "text/html",
					"content-type": "application/x-www-form-urlencoded",
					origin: baseURL,
					cookie: cookies.join("; "),
				},
				body: new URLSearchParams({ action: "confirm" }),
				redirect: "manual",
			}),
		);
	const findSession = async () => {
		const { adapter } = await before.auth.$context;
		return adapter.findOne({
			model: "session",
			where: [{ field: "token", value: session.payload }],
		});
	};
	return { session, confirmation, confirm, findSession };
}

/**
 * @see https://github.com/better-auth/better-auth/issues/12636
 */
describe("secret rotation for OAuth logout confirmation", () => {
	it.each([
		["both cookies", secretA.value, secretA.value],
		["the confirmation cookie", secretB.value, secretA.value],
		["the session cookie", secretA.value, secretB.value],
	])(
		"completes a confirmation when an earlier secret signed %s",
		async (_, sessionSecret, confirmationSecret) => {
			const { session, confirmation, confirm, findSession } = await setup();
			expect(await findSession()).not.toBeNull();

			const response = await confirm([
				await signedCookie(session, sessionSecret),
				await signedCookie(confirmation, confirmationSecret),
			]);

			expect(response.status).toBe(200);
			expect(await response.text()).toContain(
				'data-oidc-logout-state="logged-out"',
			);
			expect(await findSession()).toBeNull();
		},
	);

	it("does not delete the session for a confirmation cookie no configured secret signed", async () => {
		const { session, confirmation, confirm, findSession } = await setup();

		const response = await confirm([
			await signedCookie(session, secretB.value),
			await signedCookie(confirmation, unknownSecret.value),
		]);

		expect(response.status).toBe(400);
		expect(await response.text()).toContain(
			"The logout confirmation is invalid or expired",
		);
		expect(await findSession()).not.toBeNull();
	});
});
