import { afterEach, describe, expect, it, vi } from "vitest";
import type { VerifiedReauthentication } from "../../api";
import { APIError } from "../../api";
import { getTestInstance } from "../../test-utils/test-instance";
import { magicLink } from ".";

/**
 * @see https://github.com/better-auth/better-auth/issues/12184
 */
describe("magic link reauthentication", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	async function setup(
		options: {
			expiresAt?: () => Date;
			onVerified?: (input: VerifiedReauthentication) => void;
		} = {},
	) {
		let link = "";
		const onVerified = vi.fn((input: VerifiedReauthentication) =>
			options.onVerified?.(input),
		);
		const instance = await getTestInstance({
			plugins: [
				magicLink({
					sendMagicLink({ url }) {
						link = url;
					},
					reauthentication: {
						getContext(ctx) {
							const action = ctx.headers?.get("x-confirm-action");
							return action
								? { data: { action }, expiresAt: options.expiresAt?.() }
								: null;
						},
						onVerified,
					},
				}),
			],
		});
		const { auth, db, testUser } = instance;
		const { headers } = await instance.signInWithTestUser();

		return {
			...instance,
			headers,
			onVerified,
			getLink: () => link,
			countSessions: async () =>
				(await db.findMany({ model: "session" })).length,
			request(email = testUser.email, requestHeaders = headers) {
				const withAction = new Headers(requestHeaders);
				withAction.set("x-confirm-action", "close-account");
				return auth.api.signInMagicLink({
					body: { email, callbackURL: "/settings" },
					headers: withAction,
				});
			},
			async open(requestHeaders: HeadersInit = headers) {
				const response = await auth.handler(
					new Request(link, { headers: requestHeaders }),
				);
				const location = new URL(
					response.headers.get("location") ?? "",
					"http://localhost:3000",
				);
				return {
					path: location.pathname,
					error: location.searchParams.get("error"),
					setsSession: (response.headers.get("set-cookie") ?? "").includes(
						"session_token=",
					),
				};
			},
		};
	}

	it("confirms the current session without creating another one", async () => {
		const t = await setup();
		const current = await t.auth.api.getSession({ headers: t.headers });
		const sessions = await t.countSessions();

		await t.request();
		await expect(t.open()).resolves.toEqual({
			path: "/settings",
			error: null,
			setsSession: false,
		});

		expect(t.onVerified).toHaveBeenCalledOnce();
		expect(t.onVerified.mock.calls[0]?.[0]).toMatchObject({
			method: "magic-link",
			session: { id: current?.session.id },
			user: { id: current?.user.id },
			authenticatedAt: expect.any(Date),
			data: { action: "close-account" },
		});
		expect(await t.countSessions()).toBe(sessions);
	});

	it("returns the current session when no callback URL is given", async () => {
		const t = await setup();
		const current = await t.auth.api.getSession({ headers: t.headers });
		await t.request();
		const token = new URL(t.getLink()).searchParams.get("token") ?? "";

		const result = await t.auth.api.magicLinkVerify({
			query: { token },
			headers: t.headers,
		});

		expect(result.session.id).toBe(current?.session.id);
		expect(t.onVerified).toHaveBeenCalledOnce();
	});

	it("still signs in when the request is not a reauthentication", async () => {
		const t = await setup();
		await t.db.update({
			model: "user",
			where: [{ field: "email", value: t.testUser.email }],
			update: { emailVerified: true },
		});
		const sessions = await t.countSessions();
		await t.auth.api.signInMagicLink({
			body: { email: t.testUser.email, callbackURL: "/settings" },
			headers: t.headers,
		});

		await expect(t.open()).resolves.toMatchObject({
			error: null,
			setsSession: true,
		});
		expect(await t.countSessions()).toBe(sessions + 1);
		expect(t.onVerified).not.toHaveBeenCalled();
	});

	it("refuses to start without a session", async () => {
		const t = await setup();

		await expect(
			t.request(t.testUser.email, new Headers()),
		).rejects.toMatchObject({
			body: { code: "REAUTHENTICATION_SESSION_REQUIRED" },
		});
		expect(t.getLink()).toBe("");
	});

	it("refuses to start for another email address", async () => {
		const t = await setup();

		await expect(t.request("someone-else@example.com")).rejects.toMatchObject({
			body: { code: "REAUTHENTICATION_EMAIL_MISMATCH" },
		});
		expect(t.getLink()).toBe("");
	});

	it("refuses a link opened in another browser, and keeps it usable in the right one", async () => {
		const t = await setup();
		const other = await t.signInWithTestUser();
		await t.request();

		for (const headers of [new Headers(), other.headers]) {
			await expect(t.open(headers)).resolves.toMatchObject({
				error: "REAUTHENTICATION_SESSION_MISMATCH",
			});
		}
		expect(t.onVerified).not.toHaveBeenCalled();

		await expect(t.open()).resolves.toMatchObject({ error: null });
		expect(t.onVerified).toHaveBeenCalledOnce();
	});

	it("refuses a link after the session was revoked", async () => {
		const t = await setup();
		await t.request();
		await t.auth.api.revokeSessions({ headers: t.headers });

		await expect(t.open()).resolves.toMatchObject({
			error: "REAUTHENTICATION_SESSION_MISMATCH",
		});
		expect(t.onVerified).not.toHaveBeenCalled();
	});

	it("refuses a link sent to an address the user no longer has", async () => {
		const t = await setup();
		await t.request();
		await t.db.update({
			model: "user",
			where: [{ field: "email", value: t.testUser.email }],
			update: { email: "new-address@example.com" },
		});

		await expect(t.open()).resolves.toMatchObject({
			error: "REAUTHENTICATION_EMAIL_MISMATCH",
		});
		expect(t.onVerified).not.toHaveBeenCalled();
	});

	it("accepts a link only once", async () => {
		const t = await setup();
		await t.request();
		await t.open();

		await expect(t.open()).resolves.toMatchObject({ error: "INVALID_TOKEN" });
		expect(t.onVerified).toHaveBeenCalledOnce();
	});

	it("expires the link at the time set by the application", async () => {
		const t = await setup({ expiresAt: () => new Date(Date.now() + 30_000) });
		await t.request();
		vi.useFakeTimers({ now: Date.now() + 31_000, toFake: ["Date"] });

		await expect(t.open()).resolves.toMatchObject({
			error: "REAUTHENTICATION_EXPIRED",
		});
		expect(t.onVerified).not.toHaveBeenCalled();
	});

	it.each([
		["past", () => new Date(Date.now() - 1000)],
		["invalid", () => new Date(Number.NaN)],
	])("refuses to start with a %s expiry", async (_name, expiresAt) => {
		const t = await setup({ expiresAt });

		await expect(t.request()).rejects.toMatchObject({
			body: { code: "REAUTHENTICATION_EXPIRED" },
		});
	});

	it("redirects with the code of an error thrown by onVerified", async () => {
		const t = await setup({
			onVerified() {
				throw new APIError("FORBIDDEN", {
					code: "ACTION_NOT_ALLOWED",
					message: "This action is not allowed",
				});
			},
		});
		await t.request();

		await expect(t.open()).resolves.toMatchObject({
			error: "ACTION_NOT_ALLOWED",
			setsSession: false,
		});
	});
});
