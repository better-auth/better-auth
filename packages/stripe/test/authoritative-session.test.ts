import {
	createAuthMiddleware,
	getSessionFromCtx,
	markSessionOutsideStore,
} from "better-auth/api";
import { getTestInstance } from "better-auth/test";
import { describe, expect } from "vitest";
import { stripe } from "../src";
import { test } from "./_fixtures";

const BASE_URL = "http://localhost:3000";

/**
 * @see https://github.com/better-auth/better-auth/issues/10232
 */
describe("Stripe authoritative session reads", () => {
	async function populateCookieCache(
		auth: Awaited<ReturnType<typeof getTestInstance>>["auth"],
		headers: Headers,
	) {
		const sessionRes = await auth.api.getSession({
			headers,
			returnHeaders: true,
		});
		const refreshedSetCookie = sessionRes.headers.get("set-cookie");
		if (refreshedSetCookie) {
			const existing = headers.get("cookie") ?? "";
			const extraCookies = refreshedSetCookie
				.split(/,(?=\s*[^;]+=)/)
				.map((part) => part.split(";")[0]?.trim())
				.filter(Boolean);
			headers.set(
				"cookie",
				[existing, ...extraCookies].filter(Boolean).join("; "),
			);
		}
		expect(headers.get("cookie")).toContain("session_data");
	}

	async function revokeUserSessions(
		auth: Awaited<ReturnType<typeof getTestInstance>>["auth"],
		userId: string,
		headers: Headers,
	) {
		const ctx = await auth.$context;
		await ctx.internalAdapter.deleteUserSessions(userId);
		// Confirm the signed cookie cache still serves the revoked session on
		// non-authoritative reads.
		expect(await auth.api.getSession({ headers })).not.toBeNull();
	}

	test("rejects revoked cached sessions across subscription and billing routes", async ({
		stripeOptions,
	}) => {
		const { auth, signInWithTestUser } = await getTestInstance({
			baseURL: BASE_URL,
			trustedOrigins: [BASE_URL],
			session: {
				cookieCache: {
					enabled: true,
					maxAge: 300,
				},
			},
			hooks: {
				// Simulate an earlier hook populating ctx.context.session from the
				// cookie cache before Stripe routes run.
				before: createAuthMiddleware(async (ctx) => {
					await getSessionFromCtx(ctx);
				}),
			},
			plugins: [stripe(stripeOptions)],
		});

		const { headers, user } = await signInWithTestUser();
		await populateCookieCache(auth, headers);

		// Baseline: active session can list subscriptions and initiate upgrade.
		const activeListRes = await auth.handler(
			new Request(`${BASE_URL}/api/auth/subscription/list`, {
				method: "GET",
				headers,
			}),
		);
		expect(activeListRes.status).toBe(200);

		const ctx = await auth.$context;
		await ctx.adapter.create({
			model: "subscription",
			data: {
				plan: "starter",
				referenceId: user.id,
				stripeCustomerId: "cus_mock123",
				stripeSubscriptionId: "sub_mock123",
				status: "active",
				cancelAtPeriodEnd: false,
				seats: 1,
			},
		});

		await revokeUserSessions(auth, user.id, headers);

		const jsonHeaders = {
			cookie: headers.get("cookie") ?? "",
			"content-type": "application/json",
		};

		const listRes = await auth.handler(
			new Request(`${BASE_URL}/api/auth/subscription/list`, {
				method: "GET",
				headers,
			}),
		);
		expect(listRes.status).toBe(401);

		const upgradeRes = await auth.handler(
			new Request(`${BASE_URL}/api/auth/subscription/upgrade`, {
				method: "POST",
				headers: jsonHeaders,
				body: JSON.stringify({ plan: "premium" }),
			}),
		);
		expect(upgradeRes.status).toBe(401);

		const cancelRes = await auth.handler(
			new Request(`${BASE_URL}/api/auth/subscription/cancel`, {
				method: "POST",
				headers: jsonHeaders,
				body: JSON.stringify({ returnUrl: "/billing" }),
			}),
		);
		expect(cancelRes.status).toBe(401);

		const restoreRes = await auth.handler(
			new Request(`${BASE_URL}/api/auth/subscription/restore`, {
				method: "POST",
				headers: jsonHeaders,
				body: JSON.stringify({}),
			}),
		);
		expect(restoreRes.status).toBe(401);

		const portalRes = await auth.handler(
			new Request(`${BASE_URL}/api/auth/subscription/billing-portal`, {
				method: "POST",
				headers: jsonHeaders,
				body: JSON.stringify({ returnUrl: "/billing" }),
			}),
		);
		expect(portalRes.status).toBe(401);
	});

	test("skips checkout activation on /subscription/success when cached session is revoked", async ({
		stripeMock,
		stripeOptions,
	}) => {
		const { auth, signInWithTestUser } = await getTestInstance({
			baseURL: BASE_URL,
			trustedOrigins: [BASE_URL],
			session: {
				cookieCache: {
					enabled: true,
					maxAge: 300,
				},
			},
			hooks: {
				before: createAuthMiddleware(async (ctx) => {
					await getSessionFromCtx(ctx);
				}),
			},
			plugins: [stripe(stripeOptions)],
		});

		const { headers, user } = await signInWithTestUser();
		await populateCookieCache(auth, headers);
		await revokeUserSessions(auth, user.id, headers);

		stripeMock.checkout.sessions.retrieve.mockResolvedValue({
			id: "cs_test_revoked",
			metadata: {},
		});
		const res = await auth.handler(
			new Request(
				`${BASE_URL}/api/auth/subscription/success?callbackURL=/done&checkoutSessionId=cs_test_revoked`,
				{
					method: "GET",
					headers,
				},
			),
		);
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe(`${BASE_URL}/done`);
		expect(stripeMock.checkout.sessions.retrieve).not.toHaveBeenCalled();
	});

	test("preserves explicitly marked outside-store request sessions on Stripe routes", async ({
		stripeOptions,
	}) => {
		const syntheticToken = "synthetic-stripe-api-key-token";
		let syntheticUserId = "";
		const { auth, signInWithTestUser } = await getTestInstance({
			baseURL: BASE_URL,
			trustedOrigins: [BASE_URL],
			session: {
				cookieCache: {
					enabled: true,
					maxAge: 300,
				},
			},
			hooks: {
				before: createAuthMiddleware(async (ctx) => {
					if (ctx.headers?.get("x-api-key") === "valid-stripe-key") {
						const now = new Date();
						await markSessionOutsideStore(syntheticToken);
						ctx.context.session = {
							session: {
								id: "synthetic-session-id",
								token: syntheticToken,
								userId: syntheticUserId,
								expiresAt: new Date(now.getTime() + 60_000),
								createdAt: now,
								updatedAt: now,
							},
							user: {
								id: syntheticUserId,
								email: "synthetic@example.com",
								name: "Synthetic User",
								emailVerified: true,
								createdAt: now,
								updatedAt: now,
							},
						};
					}
				}),
			},
			plugins: [stripe(stripeOptions)],
		});

		const { user } = await signInWithTestUser();
		syntheticUserId = user.id;

		const keyHeaders = new Headers({
			"x-api-key": "valid-stripe-key",
			"content-type": "application/json",
		});

		const listRes = await auth.handler(
			new Request(`${BASE_URL}/api/auth/subscription/list`, {
				method: "GET",
				headers: keyHeaders,
			}),
		);
		expect(listRes.status).toBe(200);

		const upgradeRes = await auth.handler(
			new Request(`${BASE_URL}/api/auth/subscription/upgrade`, {
				method: "POST",
				headers: keyHeaders,
				body: JSON.stringify({ plan: "starter" }),
			}),
		);
		expect(upgradeRes.status).toBe(200);
	});
});
