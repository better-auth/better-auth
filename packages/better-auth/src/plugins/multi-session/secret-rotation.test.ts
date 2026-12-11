import type { BetterAuthOptions } from "@better-auth/core";
import { describe, expect, it } from "vitest";
import { applySetCookies } from "../../cookies/cookie-utils";
import { getTestInstance } from "../../test-utils/test-instance";
import { multiSession } from ".";

const secretA = {
	version: 1,
	value: "secret-a-that-is-at-least-32-chars-long",
};
const secretB = {
	version: 2,
	value: "secret-b-that-is-at-least-32-chars-long",
};

/**
 * @see https://github.com/better-auth/better-auth/issues/12636
 */
describe("multi-session with a rotated secret", () => {
	it("lists, and signs out of, every device session an earlier secret signed", async () => {
		const before = await getTestInstance({
			secrets: [secretA],
			plugins: [multiSession()],
		});
		const rotated = await getTestInstance(
			{
				database: (before.auth.options as BetterAuthOptions).database,
				secrets: [secretB, secretA],
				plugins: [multiSession()],
			},
			{ disableTestUser: true },
		);
		const second = { email: "second@test.com", password: "password1234" };
		await before.auth.api.signUpEmail({
			body: { ...second, name: "second" },
		});
		const headers = new Headers();
		for (const body of [
			{ email: before.testUser.email, password: before.testUser.password },
			second,
		]) {
			const response = await before.auth.api.signInEmail({
				body,
				headers,
				asResponse: true,
			});
			applySetCookies(headers, response.headers.getSetCookie());
		}
		const multiCookies = (headers.get("cookie") ?? "")
			.split("; ")
			.filter((cookie) =>
				cookie.startsWith("better-auth.session_token_multi-"),
			);
		expect(multiCookies).toHaveLength(2);

		const sessions = await rotated.auth.api.listDeviceSessions({ headers });
		expect(sessions.map(({ user }) => user.email).sort()).toEqual(
			[before.testUser.email, second.email].sort(),
		);

		await rotated.auth.api.signOut({ headers });
		const ctx = await rotated.auth.$context;
		for (const { session } of sessions) {
			await expect(
				ctx.internalAdapter.findSession(session.token),
			).resolves.toBeNull();
		}

		// A leftover device cookie must not restore a session after sign-out.
		for (const cookie of multiCookies) {
			const value = cookie.slice(cookie.indexOf("=") + 1);
			await expect(
				rotated.auth.api.getSession({
					headers: new Headers({
						cookie: `better-auth.session_token=${value}`,
					}),
				}),
			).resolves.toBeNull();
		}
	});
});
