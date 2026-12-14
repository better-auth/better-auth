import type { BetterAuthOptions } from "@better-auth/core";
import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import { describe, expect, it, vi } from "vitest";
import { oauthProvider } from "./oauth";
import { getPostLoginQuery } from "./post-login-query";

/**
 * @see https://openid.net/specs/openid-connect-core-1_0.html#AuthRequest
 */
describe("post-login authorization query", () => {
	const now = new Date("2026-01-01T10:00:00Z");
	const earlier = new Date(now.getTime() - 60_000);

	it.each(["prompt=login", "prompt=login+consent", "max_age=0", "max_age=30"])(
		"keeps the interaction pending for an existing session with %s",
		(search) => {
			expect(
				getPostLoginQuery(
					new URLSearchParams(search),
					false,
					earlier,
					now,
					now,
				),
			).toBeNull();
		},
	);

	it("requires a login event even when the session and query share a timestamp", () => {
		expect(
			getPostLoginQuery(
				new URLSearchParams({ prompt: "login" }),
				false,
				now,
				now,
				now,
			),
		).toBeNull();
	});

	it.each(["prompt=login", "max_age=0"])(
		"keeps %s pending when a new row carries an earlier authentication time",
		(search) => {
			expect(
				getPostLoginQuery(new URLSearchParams(search), true, earlier, now, now),
			).toBeNull();
		},
	);

	it("preserves the age constraint on a legacy signed query without an issue time", () => {
		const login = new URLSearchParams("prompt=login+consent");
		expect(
			getPostLoginQuery(login, true, now, now, undefined)?.get("prompt"),
		).toBe("consent");
		login.set("max_age", "0");
		expect(getPostLoginQuery(login, true, now, now, undefined)).toBeNull();
	});

	it("preserves consent and repeated resources after a successful sign-in", () => {
		const query = new URLSearchParams(
			"prompt=login+consent&max_age=0&resource=a&resource=b",
		);
		const result = getPostLoginQuery(query, true, now, now, now);
		expect(result?.get("prompt")).toBe("consent");
		expect(result?.has("max_age")).toBe(false);
		expect(result?.getAll("resource")).toEqual(["a", "b"]);
		expect(query.get("prompt")).toBe("login consent");
	});

	it("allows an existing session to continue within the requested age", () => {
		const query = new URLSearchParams("prompt=consent&max_age=60");
		expect(getPostLoginQuery(query, false, earlier, now, now)?.toString()).toBe(
			query.toString(),
		);
	});
});

/**
 * @see https://openid.net/specs/openid-connect-core-1_0.html#AuthRequest
 */
it("distinguishes a renewed session cookie from a sign-in on the same server", async () => {
	const oldSecret = {
		version: 1,
		value: "test-secret-before-rotation-at-least-32-bytes",
	};
	const newSecret = {
		version: 2,
		value: "test-secret-after-rotation-at-least-32-bytes",
	};
	const providerOptions = { loginPage: "/login", consentPage: "/consent" };
	const before = await getTestInstance({
		secrets: [oldSecret],
		plugins: [jwt(), oauthProvider(providerOptions)],
	});
	const signedIn = await before.signInWithTestUser();
	const original = await before.auth.api.getSession({
		headers: signedIn.headers,
	});
	expect(original).not.toBeNull();
	const provider = oauthProvider(providerOptions);
	const matcher = vi.spyOn(provider.hooks.after[0]!, "matcher");
	const { auth } = await getTestInstance(
		{
			database: (before.auth.options as BetterAuthOptions).database,
			secrets: [newSecret, oldSecret],
			plugins: [jwt(), provider],
		},
		{ disableTestUser: true },
	);
	const sessions = await auth.api.listSessions({
		headers: signedIn.headers,
		returnHeaders: true,
	});
	expect(sessions.response.map((session) => session.id)).toContain(
		original!.session.id,
	);
	expect(sessions.headers.get("set-cookie")).toContain(
		(await auth.$context).authCookies.sessionToken.name,
	);
	expect(matcher).toHaveLastReturnedWith(false);

	await auth.api.signInEmail({ body: before.testUser });
	expect(matcher).toHaveLastReturnedWith(true);
});
