import { makeSignature } from "better-auth/crypto";
import { getTestInstance } from "better-auth/test";
import { describe, expect, it } from "vitest";
import { electron } from "../src/index";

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

const makeTransferPayload = (expiresAt = Date.now() + 60_000) =>
	JSON.stringify({
		client_id: "electron",
		code_challenge: "challenge-from-cookie",
		state: "state-from-cookie",
		expiresAt,
	});

async function signedCookie(name: string, value: string, secret: string) {
	const signature = await makeSignature(value, secret);
	return `${name}=${encodeURIComponent(`${value}.${signature}`)}`;
}

/**
 * One instance signs with `secretA` and one has rotated to `secretB` while
 * keeping `secretA`. They share a database.
 */
async function setup() {
	const before = await getTestInstance({
		plugins: [electron()],
		secrets: [secretA],
	});
	const rotated = await getTestInstance(
		{
			plugins: [electron()],
			database: before.auth.options.database,
			secrets: [secretB, secretA],
		},
		{ disableTestUser: true },
	);
	const signIn = (cookie: string) =>
		rotated.auth.handler(
			new Request("http://localhost:3000/api/auth/sign-in/email", {
				method: "POST",
				headers: { "content-type": "application/json", cookie },
				body: JSON.stringify({
					email: before.testUser.email,
					password: before.testUser.password,
				}),
			}),
		);
	return { before, rotated, signIn };
}

/**
 * @see https://github.com/better-auth/better-auth/issues/12636
 */
describe("secret rotation for the electron transfer cookie", () => {
	it("completes a sign-in transfer started under an earlier secret", async () => {
		const { rotated, signIn } = await setup();
		const transferPayload = makeTransferPayload();

		const response = await signIn(
			await signedCookie(
				"better-auth.transfer_token",
				transferPayload,
				secretA.value,
			),
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		const { adapter } = await rotated.auth.$context;
		const [stored] = await adapter.findMany<{ value: string }>({
			model: "verification",
			where: [
				{
					field: "identifier",
					value: `electron:${body.electron_authorization_code}`,
				},
			],
		});
		expect(JSON.parse(stored!.value)).toMatchObject({
			codeChallenge: "challenge-from-cookie",
			state: "state-from-cookie",
		});
	});

	it("ignores a transfer cookie no configured secret signed", async () => {
		const { signIn } = await setup();
		const transferPayload = makeTransferPayload();

		const response = await signIn(
			await signedCookie(
				"better-auth.transfer_token",
				transferPayload,
				unknownSecret.value,
			),
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.electron_authorization_code).toBeUndefined();
	});

	it("refreshes a transfer cookie an earlier secret signed under the current secret without extending its deadline", async () => {
		const { before, rotated } = await setup();
		const { headers } = await before.signInWithTestUser();
		const expiresAt = Date.now() + 45_000;
		const transferPayload = makeTransferPayload(expiresAt);

		const response = await rotated.auth.handler(
			new Request("http://localhost:3000/api/auth/change-password", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					cookie: [
						headers.get("cookie"),
						await signedCookie(
							"better-auth.transfer_token",
							transferPayload,
							secretA.value,
						),
					].join("; "),
				},
				body: JSON.stringify({
					currentPassword: before.testUser.password,
					newPassword: before.testUser.password,
					revokeOtherSessions: true,
				}),
			}),
		);

		expect(response.status).toBe(200);
		const refreshed = response.headers
			.getSetCookie()
			.find((cookie) => cookie.startsWith("better-auth.transfer_token="));
		expect(refreshed).toBeDefined();
		const cookieValue = decodeURIComponent(
			refreshed!.split(";")[0]!.slice("better-auth.transfer_token=".length),
		);
		expect(cookieValue).toBe(
			`${transferPayload}.${await makeSignature(transferPayload, secretB.value)}`,
		);
		const maxAgeMatch = refreshed!.match(/Max-Age=(\d+)/i);
		expect(maxAgeMatch).not.toBeNull();
		expect(Number(maxAgeMatch![1])).toBeLessThanOrEqual(45);
	});
});
