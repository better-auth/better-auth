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

	it.each(["prompt=login", "prompt=login+consent"])(
		"keeps %s pending without a sign-in, even when timestamps match",
		(search) => {
			expect(
				getPostLoginQuery(new URLSearchParams(search), undefined, now, now),
			).toBeNull();
		},
	);

	it.each(["max_age=0", "max_age=30"])(
		"preserves %s after sign-in when the session predates the request",
		(search) => {
			const query = new URLSearchParams(`prompt=login&${search}`);
			expect(getPostLoginQuery(query, {}, earlier, now)?.toString()).toBe(
				search,
			);
		},
	);

	it("keeps max_age=0 for an existing session even when timestamps match", () => {
		const query = new URLSearchParams("max_age=0");
		expect(getPostLoginQuery(query, undefined, now, now)?.toString()).toBe(
			"max_age=0",
		);
	});

	it("retains max_age=0 when a sign-in server clock lags behind the signed request", () => {
		const query = new URLSearchParams("prompt=login&max_age=0");
		const authenticatedAt = new Date(now.getTime() - 1);
		expect(getPostLoginQuery(query, {}, authenticatedAt, now)?.toString()).toBe(
			"max_age=0",
		);
	});

	it("uses an untouched sign-in time only when storage rounds it to seconds", () => {
		const issuedAt = new Date(now.getTime() + 100);
		const authentication = {
			unroundedCreatedAt: new Date(now.getTime() + 400),
		};
		const query = new URLSearchParams("prompt=login+consent&max_age=0");
		expect(
			getPostLoginQuery(query, authentication, now, issuedAt)?.toString(),
		).toBe("prompt=consent");
		expect(
			getPostLoginQuery(query, authentication, earlier, issuedAt)?.toString(),
		).toBe("prompt=consent&max_age=0");
	});

	it("preserves the age constraint on a legacy signed query without an issue time", () => {
		const query = new URLSearchParams("prompt=login+consent&max_age=0");
		expect(getPostLoginQuery(query, {}, now, undefined)?.toString()).toBe(
			"prompt=consent&max_age=0",
		);
	});

	it("preserves consent and repeated resources after a successful sign-in", () => {
		const query = new URLSearchParams(
			"prompt=login+consent&max_age=0&resource=a&resource=b",
		);
		const result = getPostLoginQuery(query, {}, now, now);
		expect(result?.get("prompt")).toBe("consent");
		expect(result?.has("max_age")).toBe(false);
		expect(result?.getAll("resource")).toEqual(["a", "b"]);
		expect(query.get("prompt")).toBe("login consent");
	});

	it("leaves the age check for an existing session to authorization", () => {
		const query = new URLSearchParams("prompt=consent&max_age=60");
		expect(getPostLoginQuery(query, undefined, now, now)?.toString()).toBe(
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
