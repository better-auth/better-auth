import { createAuthEndpoint } from "@better-auth/core/api";
import { describe, expect, it } from "vitest";
import { sessionMiddleware } from "../api";
import { getTestInstance } from "../test-utils/test-instance";
import { parseSetCookieHeader } from "./cookie-utils";
import {
	invalidateSessionCookieCache,
	refreshSessionCookieCache,
	setSessionCookie,
} from "./index";

const cacheHelpersPlugin = {
	id: "cookie-cache-helpers-test",
	endpoints: {
		refreshCache: createAuthEndpoint(
			"/cookie-cache-helpers/refresh",
			{
				method: "POST",
				use: [sessionMiddleware],
			},
			async (ctx) => {
				const session = ctx.context.session;
				if (!session) {
					throw new Error("Session required");
				}
				await ctx.context.internalAdapter.updateSession(session.session.token, {
					theme: "updated",
				});
				await refreshSessionCookieCache(ctx);
				return ctx.json({ refreshed: true });
			},
		),
		invalidateCache: createAuthEndpoint(
			"/cookie-cache-helpers/invalidate",
			{
				method: "POST",
				use: [sessionMiddleware],
			},
			async (ctx) => {
				const session = ctx.context.session;
				if (!session) {
					throw new Error("Session required");
				}
				await ctx.context.internalAdapter.updateSession(session.session.token, {
					theme: "updated",
				});
				invalidateSessionCookieCache(ctx);
				return ctx.json({ invalidated: true });
			},
		),
		deleteSessionAndRefresh: createAuthEndpoint(
			"/cookie-cache-helpers/delete-and-refresh",
			{
				method: "POST",
				use: [sessionMiddleware],
			},
			async (ctx) => {
				const session = ctx.context.session;
				if (!session) {
					throw new Error("Session required");
				}
				await ctx.context.internalAdapter.deleteSession(session.session.token);
				await refreshSessionCookieCache(ctx);
				return ctx.json({ deleted: true });
			},
		),
		refreshChunkedCache: createAuthEndpoint(
			"/cookie-cache-helpers/refresh-chunked",
			{
				method: "POST",
				use: [sessionMiddleware],
			},
			async (ctx) => {
				const session = ctx.context.session;
				if (!session) {
					throw new Error("Session required");
				}
				await ctx.context.internalAdapter.updateSession(session.session.token, {
					theme: "updated",
					blob: "x".repeat(5000),
				});
				await refreshSessionCookieCache(ctx);
				return ctx.json({ refreshed: true });
			},
		),
		setRememberMeFalseAndRefresh: createAuthEndpoint(
			"/cookie-cache-helpers/remember-me-false-and-refresh",
			{
				method: "POST",
				use: [sessionMiddleware],
			},
			async (ctx) => {
				const session = ctx.context.session;
				if (!session) {
					throw new Error("Session required");
				}
				await setSessionCookie(ctx, session, true);
				await refreshSessionCookieCache(ctx);
				return ctx.json({ refreshed: true });
			},
		),
	},
};

type TestSession = {
	session: {
		theme: string;
		blob: string;
	};
};

async function setup(options?: { rememberMe?: boolean }) {
	const instance = await getTestInstance({
		session: {
			cookieCache: {
				enabled: true,
				maxAge: 300,
			},
			additionalFields: {
				theme: {
					type: "string",
					defaultValue: "light",
				},
				blob: {
					type: "string",
					defaultValue: "short",
				},
			},
		},
		plugins: [cacheHelpersPlugin],
	});
	const headers = new Headers();
	await instance.client.signIn.email(
		{
			email: instance.testUser.email,
			password: instance.testUser.password,
			...(options?.rememberMe === undefined
				? {}
				: { rememberMe: options.rememberMe }),
		},
		{
			onSuccess: instance.cookieSetter(headers),
		},
	);
	const session = await instance.client.getSession({
		fetchOptions: {
			headers,
			onSuccess: instance.cookieSetter(headers),
		},
	});
	expect((session.data as TestSession | null)?.session.theme).toBe("light");
	return { ...instance, headers, sessionToken: session.data!.session.token };
}

/**
 * @see https://github.com/better-auth/better-auth/issues/11501
 */
describe("session cookie cache helpers", () => {
	it("rebuilds the cookie cache from the current session row", async () => {
		const { auth, client, headers, cookieSetter, sessionToken } = await setup();

		let rawSetCookie = "";
		const result = await client.$fetch("/cookie-cache-helpers/refresh", {
			method: "POST",
			headers,
			onResponse(context) {
				rawSetCookie = context.response.headers.get("set-cookie") ?? "";
			},
			onSuccess: cookieSetter(headers),
		});
		expect(result.error).toBeNull();
		expect(
			parseSetCookieHeader(rawSetCookie).has("better-auth.session_data"),
		).toBe(true);

		// Change the row again without refreshing the cache. The cached value
		// must still be the one written by refreshSessionCookieCache.
		const ctx = await auth.$context;
		await ctx.internalAdapter.updateSession(sessionToken, { theme: "later" });
		const cached = await client.getSession({ fetchOptions: { headers } });
		expect((cached.data as TestSession | null)?.session.theme).toBe("updated");
	});

	it("invalidates the cookie cache so the next read uses the updated row", async () => {
		const { client, headers, cookieSetter } = await setup();

		let rawSetCookie = "";
		const result = await client.$fetch("/cookie-cache-helpers/invalidate", {
			method: "POST",
			headers,
			onResponse(context) {
				rawSetCookie = context.response.headers.get("set-cookie") ?? "";
			},
			onSuccess: cookieSetter(headers),
		});
		expect(result.error).toBeNull();
		const invalidated = parseSetCookieHeader(rawSetCookie).get(
			"better-auth.session_data",
		);
		expect(invalidated?.value).toBe("");
		expect(invalidated?.["max-age"]).toBe(0);

		const next = await client.getSession({
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		expect((next.data as TestSession | null)?.session.theme).toBe("updated");
	});

	it("keeps the cache cookie non-persistent when rememberMe is false", async () => {
		const { client, headers, cookieSetter } = await setup({
			rememberMe: false,
		});

		let rawSetCookie = "";
		const result = await client.$fetch("/cookie-cache-helpers/refresh", {
			method: "POST",
			headers,
			onResponse(context) {
				rawSetCookie = context.response.headers.get("set-cookie") ?? "";
			},
			onSuccess: cookieSetter(headers),
		});
		expect(result.error).toBeNull();
		const refreshed = parseSetCookieHeader(rawSetCookie).get(
			"better-auth.session_data",
		);
		expect(refreshed?.value).not.toBe("");
		expect(refreshed?.["max-age"]).toBeUndefined();
	});

	it("invalidates the cache when the session row no longer exists", async () => {
		const { client, headers, cookieSetter } = await setup();

		let rawSetCookie = "";
		const result = await client.$fetch(
			"/cookie-cache-helpers/delete-and-refresh",
			{
				method: "POST",
				headers,
				onResponse(context) {
					rawSetCookie = context.response.headers.get("set-cookie") ?? "";
				},
				onSuccess: cookieSetter(headers),
			},
		);
		expect(result.error).toBeNull();
		const invalidated = parseSetCookieHeader(rawSetCookie).get(
			"better-auth.session_data",
		);
		expect(invalidated?.["max-age"]).toBe(0);

		const next = await client.getSession({ fetchOptions: { headers } });
		expect(next.data).toBeNull();
	});

	it("expires existing cache chunks when invalidating", async () => {
		const { auth, client, headers, cookieSetter, sessionToken } = await setup();
		const ctx = await auth.$context;
		await ctx.internalAdapter.updateSession(sessionToken, {
			blob: "x".repeat(5000),
		});

		let refreshSetCookie = "";
		const refreshed = await client.$fetch("/cookie-cache-helpers/refresh", {
			method: "POST",
			headers,
			onResponse(context) {
				refreshSetCookie = context.response.headers.get("set-cookie") ?? "";
			},
			onSuccess: cookieSetter(headers),
		});
		expect(refreshed.error).toBeNull();
		const chunkNames = Array.from(
			parseSetCookieHeader(refreshSetCookie).keys(),
		).filter((name) => /^better-auth\.session_data\.\d+$/.test(name));
		expect(chunkNames.length).toBeGreaterThan(1);
		expect(headers.get("cookie")).toContain("session_data.0");

		let invalidateSetCookie = "";
		const invalidated = await client.$fetch(
			"/cookie-cache-helpers/invalidate",
			{
				method: "POST",
				headers,
				onResponse(context) {
					invalidateSetCookie =
						context.response.headers.get("set-cookie") ?? "";
				},
				onSuccess: cookieSetter(headers),
			},
		);
		expect(invalidated.error).toBeNull();
		const expired = parseSetCookieHeader(invalidateSetCookie);
		for (const name of chunkNames) {
			const cookie = expired.get(name);
			expect(cookie?.value).toBe("");
			expect(cookie?.["max-age"]).toBe(0);
		}
	});

	it("replaces a pending cache cookie when refreshing to a chunked value", async () => {
		const { client, headers, cookieSetter } = await setup();
		// Remove the cache cookie so sessionMiddleware writes a small pending
		// cache cookie before the plugin enlarges the session field.
		const requestHeaders = new Headers(headers);
		requestHeaders.set(
			"cookie",
			(requestHeaders.get("cookie") ?? "")
				.split("; ")
				.filter((entry) => !entry.startsWith("better-auth.session_data"))
				.join("; "),
		);

		let rawSetCookie = "";
		const result = await client.$fetch(
			"/cookie-cache-helpers/refresh-chunked",
			{
				method: "POST",
				headers: requestHeaders,
				onResponse(context) {
					rawSetCookie = context.response.headers.get("set-cookie") ?? "";
				},
				onSuccess: cookieSetter(requestHeaders),
			},
		);
		expect(result.error).toBeNull();
		const parsed = parseSetCookieHeader(rawSetCookie);
		const chunkNames = Array.from(parsed.keys()).filter((name) =>
			/^better-auth\.session_data\.\d+$/.test(name),
		);
		expect(chunkNames.length).toBeGreaterThan(1);
		expect(parsed.get("better-auth.session_data")?.value ?? "").toBe("");

		const next = await client.getSession({
			fetchOptions: { headers: requestHeaders },
		});
		const session = next.data as TestSession | null;
		expect(session?.session.theme).toBe("updated");
		expect(session?.session.blob.length).toBe(5000);
	});

	it("keeps session_data non-persistent when rememberMe is disabled in the same request", async () => {
		const { client, headers, cookieSetter } = await setup();

		let rawSetCookie = "";
		const result = await client.$fetch(
			"/cookie-cache-helpers/remember-me-false-and-refresh",
			{
				method: "POST",
				headers,
				onResponse(context) {
					rawSetCookie = context.response.headers.get("set-cookie") ?? "";
				},
				onSuccess: cookieSetter(headers),
			},
		);
		expect(result.error).toBeNull();
		const refreshed = parseSetCookieHeader(rawSetCookie).get(
			"better-auth.session_data",
		);
		expect(refreshed?.value).not.toBe("");
		expect(refreshed?.["max-age"]).toBeUndefined();
	});
});
