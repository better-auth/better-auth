import type { BetterAuthOptions } from "@better-auth/core";
import { describe, expect, it } from "vitest";
import { makeSignature } from "../crypto";
import { getTestInstance } from "../test-utils/test-instance";
import { applySetCookies, parseSetCookieHeader } from "./cookie-utils";
import { getCookieCache } from "./index";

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

/** Turn a response's `Set-Cookie` headers into a request `Cookie` header. */
function cookieHeader(response: Response | Headers) {
	const headers = response instanceof Response ? response.headers : response;
	return headers
		.getSetCookie()
		.map((cookie) => cookie.split(";")[0])
		.join("; ");
}

/** Merge the cookies a response sets into an earlier `Cookie` header. */
function withSetCookies(cookie: string, response: Response) {
	const headers = new Headers({ cookie });
	applySetCookies(headers, response.headers.getSetCookie());
	return headers.get("cookie") ?? "";
}

async function signedValue(value: string, secret: string) {
	return `${value}.${await makeSignature(value, secret)}`;
}

/**
 * One instance signs with `secretA`, one has rotated to `secretB` while
 * keeping `secretA`, and one has dropped `secretA`. They share a database.
 */
async function createRotation(options: Partial<BetterAuthOptions> = {}) {
	const before = await getTestInstance({ ...options, secrets: [secretA] });
	const database =
		options.database === undefined && "database" in options
			? undefined
			: before.auth.options.database;
	const rotated = await getTestInstance(
		{ ...options, database, secrets: [secretB, secretA] },
		{ disableTestUser: true },
	);
	const dropped = await getTestInstance(
		{ ...options, database, secrets: [secretB] },
		{ disableTestUser: true },
	);
	const signIn = async (rememberMe?: boolean) =>
		cookieHeader(
			await before.auth.api.signInEmail({
				body: {
					email: before.testUser.email,
					password: before.testUser.password,
					rememberMe,
				},
				asResponse: true,
			}),
		);
	return { before, rotated, dropped, signIn };
}

/**
 * @see https://github.com/better-auth/better-auth/issues/12636
 */
describe("secret rotation for session cookies", () => {
	it("accepts a session cookie an earlier secret signed and re-signs it with the current secret", async () => {
		const { before, rotated, dropped, signIn } = await createRotation();
		const cookie = await signIn();

		const response = await rotated.auth.api.getSession({
			headers: new Headers({ cookie }),
			asResponse: true,
		});
		const session = await response.json();
		expect(session?.user.email).toBe(before.testUser.email);

		const sessionToken = parseSetCookieHeader(
			response.headers.get("set-cookie") || "",
		).get("better-auth.session_token");
		expect(decodeURIComponent(sessionToken?.value ?? "")).toBe(
			await signedValue(session.session.token, secretB.value),
		);
		const maxAge = Number(sessionToken?.["max-age"]);
		expect(maxAge).toBeGreaterThan(0);
		expect(maxAge).toBeLessThanOrEqual(60 * 60 * 24 * 7);

		const afterRemoval = await dropped.auth.api.getSession({
			headers: new Headers({ cookie: withSetCookies(cookie, response) }),
		});
		expect(afterRemoval?.session.token).toBe(session.session.token);
		await expect(
			dropped.auth.api.getSession({ headers: new Headers({ cookie }) }),
		).resolves.toBeNull();
	});

	it("rejects a session cookie signed by a secret that is not configured", async () => {
		const { before, rotated } = await createRotation();
		const other = await getTestInstance(
			{ database: before.auth.options.database, secrets: [unknownSecret] },
			{ disableTestUser: true },
		);
		const signIn = await other.auth.api.signInEmail({
			body: {
				email: before.testUser.email,
				password: before.testUser.password,
			},
			asResponse: true,
		});

		const response = await rotated.auth.api.getSession({
			headers: new Headers({ cookie: cookieHeader(signIn) }),
			asResponse: true,
		});
		expect(await response.json()).toBeNull();
		expect(response.headers.get("set-cookie") ?? "").not.toContain(
			"better-auth.session_token=",
		);
	});

	it("keeps a session that should not be remembered as a browser-session cookie", async () => {
		const { rotated, signIn } = await createRotation();
		const cookie = await signIn(false);

		const response = await rotated.auth.api.getSession({
			headers: new Headers({ cookie }),
			asResponse: true,
		});
		const session = await response.json();
		expect(session).not.toBeNull();

		const setCookies = parseSetCookieHeader(
			response.headers.get("set-cookie") || "",
		);
		const sessionToken = setCookies.get("better-auth.session_token");
		expect(decodeURIComponent(sessionToken?.value ?? "")).toBe(
			await signedValue(session.session.token, secretB.value),
		);
		expect(sessionToken?.["max-age"]).toBeUndefined();
		const dontRemember = setCookies.get("better-auth.dont_remember");
		expect(decodeURIComponent(dontRemember?.value ?? "")).toBe(
			await signedValue("true", secretB.value),
		);
		expect(dontRemember?.["max-age"]).toBeUndefined();

		// Endpoints that re-issue the session cookie read the marker an earlier
		// secret signed, and keep the cookie without a Max-Age.
		const updated = await rotated.auth.api.updateUser({
			body: { name: "renamed" },
			headers: new Headers({ cookie }),
			asResponse: true,
		});
		expect(updated.status).toBe(200);
		const refreshedToken = parseSetCookieHeader(
			updated.headers.get("set-cookie") || "",
		).get("better-auth.session_token");
		expect(decodeURIComponent(refreshedToken?.value ?? "")).toBe(
			await signedValue(session.session.token, secretB.value),
		);
		expect(refreshedToken?.["max-age"]).toBeUndefined();
	});

	it("signs the user out with a session cookie an earlier secret signed", async () => {
		const { before, rotated, signIn } = await createRotation();
		const cookie = await signIn();
		const session = await before.auth.api.getSession({
			headers: new Headers({ cookie }),
		});

		await rotated.auth.api.signOut({ headers: new Headers({ cookie }) });

		const ctx = await rotated.auth.$context;
		await expect(
			ctx.internalAdapter.findSession(session!.session.token),
		).resolves.toBeNull();
	});

	it("accepts a session cookie signed with the legacy `secret` after switching to `secrets`", async () => {
		const legacyOptions: Partial<BetterAuthOptions> = { secret: secretA.value };
		const legacy = await getTestInstance(legacyOptions);
		const migrated = await getTestInstance(
			{
				database: legacy.auth.options.database,
				secret: secretA.value,
				secrets: [secretB],
			},
			{ disableTestUser: true },
		);
		const signIn = await legacy.auth.api.signInEmail({
			body: {
				email: legacy.testUser.email,
				password: legacy.testUser.password,
			},
			asResponse: true,
		});

		const session = await migrated.auth.api.getSession({
			headers: new Headers({ cookie: cookieHeader(signIn) }),
		});
		expect(session?.user.email).toBe(legacy.testUser.email);
	});

	describe.each(["compact", "jwt", "jwe"] as const)(
		"%s cookie cache",
		(strategy) => {
			const sessionOptions = {
				cookieCache: { enabled: true, strategy, maxAge: 300 },
			} satisfies BetterAuthOptions["session"];

			it("replaces a cache an earlier secret signed with one the current secret signs", async () => {
				const { rotated, signIn } = await createRotation({
					session: sessionOptions,
				});
				const cookie = await signIn();
				const request = new Headers({ cookie });
				expect(
					await getCookieCache(request, { strategy, secrets: [secretA] }),
				).not.toBeNull();

				const response = await rotated.auth.api.getSession({
					headers: request,
					asResponse: true,
				});
				expect(await response.json()).not.toBeNull();

				const renewed = new Headers({
					cookie: withSetCookies(cookie, response),
				});
				expect(
					await getCookieCache(renewed, { strategy, secrets: [secretB] }),
				).not.toBeNull();
				expect(
					await getCookieCache(request, { strategy, secrets: [secretB] }),
				).toBeNull();
			});

			it("re-signs a stateless session cache without extending it", async () => {
				const { rotated, dropped, signIn } = await createRotation({
					database: undefined,
					session: sessionOptions,
				});
				const cookie = await signIn();
				const request = new Headers({ cookie });
				const cached = await getCookieCache(request, {
					strategy,
					secrets: [secretA],
				});
				expect(cached).not.toBeNull();

				const response = await rotated.auth.api.getSession({
					headers: request,
					asResponse: true,
				});
				const session = await response.json();
				expect(session?.session.token).toBe(cached?.session.token);

				const sessionData = parseSetCookieHeader(
					response.headers.get("set-cookie") || "",
				).get("better-auth.session_data");
				expect(Number(sessionData?.["max-age"])).toBeLessThanOrEqual(300);
				const renewed = new Headers({
					cookie: withSetCookies(cookie, response),
				});
				const renewedCache = await getCookieCache(renewed, {
					strategy,
					secrets: [secretB],
				});
				expect(renewedCache?.updatedAt).toBe(cached?.updatedAt);

				const afterRemoval = await dropped.auth.api.getSession({
					headers: renewed,
				});
				expect(afterRemoval?.session.token).toBe(cached?.session.token);
			});
		},
	);
});

describe("getCookieCache with versioned secrets", () => {
	it("reads `BETTER_AUTH_SECRETS` when no secret is passed", async () => {
		const { signIn } = await createRotation({
			session: { cookieCache: { enabled: true } },
		});
		const request = new Headers({ cookie: await signIn() });
		const previous = process.env.BETTER_AUTH_SECRETS;
		process.env.BETTER_AUTH_SECRETS = `${secretB.version}:${secretB.value},${secretA.version}:${secretA.value}`;
		try {
			expect(await getCookieCache(request)).not.toBeNull();
		} finally {
			if (previous === undefined) {
				delete process.env.BETTER_AUTH_SECRETS;
			} else {
				process.env.BETTER_AUTH_SECRETS = previous;
			}
		}
	});
});
