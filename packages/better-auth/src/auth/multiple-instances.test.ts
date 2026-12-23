import type { BetterAuthOptions } from "@better-auth/core";
import { createAuthMiddleware } from "@better-auth/core/api";
import { describe, expect, it, vi } from "vitest";
import { getTestInstance } from "../test-utils/test-instance";

const signUpBody = (name: string) => ({
	name,
	email: `${name}@example.com`,
	password: "password-1234",
});

/**
 * @see https://github.com/better-auth/better-auth/issues/13577
 */
describe("calls to another auth instance from a hook", () => {
	async function createInstance(options: Partial<BetterAuthOptions> = {}) {
		const { auth } = await getTestInstance(options, { disableTestUser: true });
		const ctx = await auth.$context;
		return {
			auth,
			ctx,
			emails: async () =>
				(await ctx.adapter.findMany<{ email: string }>({ model: "user" }))
					.map(({ email }) => email)
					.sort(),
		};
	}

	/** Options that run `before` and `after` around creating each user. */
	const beforeUserCreate = (
		before: (email: string) => Promise<unknown>,
		after?: (email: string) => void,
	): Partial<BetterAuthOptions> => ({
		databaseHooks: {
			user: {
				create: {
					before: async (user) => {
						await before(user.email);
					},
					after: async (user) => {
						after?.(user.email);
					},
				},
			},
		},
	});

	it("writes each user to the database of its own instance", async () => {
		const b = await createInstance();
		const a = await createInstance(
			beforeUserCreate(() =>
				b.auth.api.signUpEmail({ body: signUpBody("for-b") }),
			),
		);

		await a.auth.api.signUpEmail({ body: signUpBody("for-a") });

		expect(await a.emails()).toEqual(["for-a@example.com"]);
		expect(await b.emails()).toEqual(["for-b@example.com"]);
		const { user } = await b.auth.api.signInEmail({
			body: signUpBody("for-b"),
		});
		expect(user.email).toBe("for-b@example.com");
	});

	it("reads the session of the other instance in a request hook", async () => {
		const b = await createInstance();
		const { token } = await b.auth.api.signUpEmail({
			body: signUpBody("for-b"),
		});
		const headers = new Headers({ authorization: `Bearer ${token}` });
		const seen: Array<string | undefined> = [];
		const a = await createInstance({
			hooks: {
				before: createAuthMiddleware(async () => {
					const session = await b.auth.api.getSession({ headers });
					seen.push(session?.user.email);
				}),
			},
		});

		const response = await a.auth.handler(
			new Request("http://localhost:3000/api/auth/ok"),
		);

		expect(response.status).toBe(200);
		expect(seen).toEqual(["for-b@example.com"]);
	});

	it("keeps the other instance's user when the outer sign-up rolls back", async () => {
		const events: string[] = [];
		const b = await createInstance(
			beforeUserCreate(
				async () => {},
				(email) => events.push(email),
			),
		);
		const a = await createInstance({
			databaseHooks: {
				user: {
					create: {
						after: async (user) => {
							events.push(user.email);
						},
					},
				},
				account: {
					create: {
						before: async () => {
							await b.auth.api.signUpEmail({ body: signUpBody("for-b") });
							throw new Error("a fails");
						},
					},
				},
			},
		});

		await expect(
			a.auth.api.signUpEmail({ body: signUpBody("for-a") }),
		).rejects.toThrow("a fails");

		expect(await a.emails()).toEqual([]);
		expect(await b.emails()).toEqual(["for-b@example.com"]);
		expect(events).toEqual(["for-b@example.com"]);
	});

	it("rolls back only the other instance when its sign-up fails", async () => {
		const b = await createInstance({
			databaseHooks: {
				account: {
					create: {
						before: async () => {
							throw new Error("b fails");
						},
					},
				},
			},
		});
		const failure = vi.fn();
		const a = await createInstance(
			beforeUserCreate(() =>
				b.auth.api.signUpEmail({ body: signUpBody("for-b") }).catch(failure),
			),
		);

		await a.auth.api.signUpEmail({ body: signUpBody("for-a") });

		expect(failure).toHaveBeenCalledWith(
			expect.objectContaining({ message: "b fails" }),
		);
		expect(await a.emails()).toEqual(["for-a@example.com"]);
		expect(await b.emails()).toEqual([]);
	});

	it("runs the other instance's after hooks without waiting for the outer transaction", async () => {
		const events: string[] = [];
		const b = await createInstance({
			databaseHooks: {
				user: {
					update: {
						after: async (user) => {
							events.push(`b updated ${user.name}`);
						},
					},
				},
			},
		});
		const { user } = await b.auth.api.signUpEmail({
			body: signUpBody("for-b"),
		});
		const a = await createInstance(
			beforeUserCreate(async () => {
				await b.ctx.internalAdapter.updateUser(user.id, { name: "renamed" });
				events.push("a continues");
				throw new Error("a fails");
			}),
		);

		await expect(
			a.auth.api.signUpEmail({ body: signUpBody("for-a") }),
		).rejects.toThrow();

		expect(events).toEqual(["b updated renamed", "a continues"]);
	});

	it("rejoins the outer transaction when the other instance calls back", async () => {
		const callBack = vi.fn<() => Promise<unknown>>();
		const b = await createInstance(beforeUserCreate(() => callBack()));
		let failOuter = false;
		const a = await createInstance({
			databaseHooks: {
				user: {
					create: {
						before: async (user) => {
							if (user.email !== "outer-a@example.com") return;
							await b.auth.api.signUpEmail({
								body: signUpBody(failOuter ? "second-b" : "first-b"),
							});
							if (failOuter) throw new Error("a fails");
						},
					},
				},
			},
		});
		callBack.mockImplementation(() =>
			a.auth.api.signUpEmail({ body: signUpBody("inner-a") }),
		);

		failOuter = true;
		await expect(
			a.auth.api.signUpEmail({ body: signUpBody("outer-a") }),
		).rejects.toThrow();
		// The inner user was part of the outer transaction, so it is gone too.
		expect(callBack).toHaveBeenCalledOnce();
		expect(await a.emails()).toEqual([]);
		expect(await b.emails()).toEqual(["second-b@example.com"]);

		failOuter = false;
		await a.auth.api.signUpEmail({ body: signUpBody("outer-a") });
		expect(await a.emails()).toEqual([
			"inner-a@example.com",
			"outer-a@example.com",
		]);
		expect(await b.emails()).toEqual([
			"first-b@example.com",
			"second-b@example.com",
		]);
	});
});
