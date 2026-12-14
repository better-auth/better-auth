import { APIError } from "@better-auth/core/error";
import { getTestInstance } from "better-auth/test";
import { describe, expect, it, vi } from "vitest";
import { createAuthenticator } from "../test/webauthn";
import type { Passkey, PasskeyOptions } from ".";
import { passkey } from ".";

const ORIGIN = "http://localhost:3000";

async function setup(options?: PasskeyOptions) {
	const instance = await getTestInstance({
		baseURL: ORIGIN,
		plugins: [
			passkey({
				...options,
				stepUp: {
					enabled: true,
					authorizeFirstPasskey: async () => true,
					...options?.stepUp,
				},
			}),
		],
	});
	const { auth, client, cookieSetter } = instance;
	const context = await auth.$context;

	const signIn = async (email: string, password: string) => {
		const { headers, res } = await instance.signInWithUser(email, password);
		headers.set("origin", ORIGIN);
		return { headers, user: res.user };
	};

	const registerPasskey = async (headers: Headers) => {
		const authenticator = await createAuthenticator("localhost");
		const options = await client.$fetch<{ challenge: string }>(
			"/passkey/generate-register-options",
			{ method: "GET", headers, onResponse: cookieSetter(headers) },
		);
		const result = await client.$fetch<Passkey>(
			"/passkey/verify-registration",
			{
				method: "POST",
				headers,
				body: {
					response: authenticator.register(options.data!.challenge, {
						origin: ORIGIN,
						userVerified: true,
					}),
				},
			},
		);
		expect(result.error).toBeNull();
		return authenticator;
	};

	const requestStepUp = async (headers: Headers, action?: string) => {
		const result = await client.$fetch<{
			challenge: string;
			userVerification: string;
			allowCredentials: { id: string }[];
		}>("/passkey/generate-step-up-options", {
			method: "POST",
			headers,
			body: action === undefined ? {} : { action },
			onResponse: cookieSetter(headers),
		});
		return result;
	};

	const findPasskey = (credentialID: string) =>
		context.adapter.findOne<Passkey>({
			model: "passkey",
			where: [{ field: "credentialID", value: credentialID }],
		});

	const { headers, user } = await signIn("test@test.com", "test123456");
	return {
		...instance,
		context,
		headers,
		user,
		signIn,
		registerPasskey,
		requestStepUp,
		findPasskey,
	};
}

const errorCode = async (promise: Promise<unknown>) => {
	const error = await promise.then(
		() => null,
		(e: unknown) => e,
	);
	expect(error).toBeInstanceOf(APIError);
	return (error as APIError).body?.code;
};

/**
 * @see https://github.com/better-auth/better-auth/issues/8071
 */
describe("passkey step-up", () => {
	it("confirms the signed-in user's passkey without creating a session", async () => {
		const { auth, context, headers, user, registerPasskey, requestStepUp } =
			await setup();
		const authenticator = await registerPasskey(headers);
		const sessionsBefore = await context.internalAdapter.listSessions(user.id);

		const options = await requestStepUp(headers);
		expect(options.data?.userVerification).toBe("required");
		expect(options.data?.allowCredentials.map((c) => c.id)).toEqual([
			authenticator.id,
		]);

		const result = await auth.api.verifyPasskeyStepUp({
			headers,
			body: {
				response: await authenticator.assert(options.data!.challenge, {
					origin: ORIGIN,
					userVerified: true,
				}),
			},
		});

		expect(result).toMatchObject({ userId: user.id, userVerified: true });
		const sessionsAfter = await context.internalAdapter.listSessions(user.id);
		expect(sessionsAfter.map((s) => s.id)).toEqual(
			sessionsBefore.map((s) => s.id),
		);
	});

	it("saves the signature counter and accepts each confirmation once", async () => {
		const { auth, headers, registerPasskey, requestStepUp, findPasskey } =
			await setup();
		const authenticator = await registerPasskey(headers);
		const options = await requestStepUp(headers);
		const response = await authenticator.assert(options.data!.challenge, {
			origin: ORIGIN,
			userVerified: true,
		});

		await auth.api.verifyPasskeyStepUp({ headers, body: { response } });
		expect((await findPasskey(authenticator.id))?.counter).toBe(1);

		expect(
			await errorCode(
				auth.api.verifyPasskeyStepUp({ headers, body: { response } }),
			),
		).toBe("CHALLENGE_NOT_FOUND");
	});

	it("does not move the counter back past a concurrent confirmation", async () => {
		let raiseCounter = async () => {};
		const { auth, headers, registerPasskey, requestStepUp, findPasskey } =
			await setup({
				stepUp: { afterVerification: () => raiseCounter() },
			});
		const authenticator = await registerPasskey(headers);
		const stored = (await findPasskey(authenticator.id))!;
		const { adapter } = await auth.$context;
		raiseCounter = async () => {
			await adapter.update({
				model: "passkey",
				where: [{ field: "id", value: stored.id }],
				update: { counter: 10 },
			});
		};
		const options = await requestStepUp(headers);

		await auth.api.verifyPasskeyStepUp({
			headers,
			body: {
				response: await authenticator.assert(options.data!.challenge, {
					origin: ORIGIN,
					userVerified: true,
				}),
			},
		});

		expect((await findPasskey(authenticator.id))?.counter).toBe(10);
	});

	it("requires a session to request options", async () => {
		const { requestStepUp } = await setup();

		const result = await requestStepUp(new Headers({ origin: ORIGIN }));

		expect(result.error?.status).toBe(401);
	});

	it("rejects a user with no passkeys before any prompt", async () => {
		const { headers, requestStepUp } = await setup();

		const result = await requestStepUp(headers);

		expect(result.error?.status).toBe(400);
		expect(result.error).toMatchObject({ code: "NO_PASSKEYS_REGISTERED" });
	});

	it("requires authorizeFirstPasskey when confirmations are enabled", () => {
		const authorizeFirstPasskey = async () => true;
		const withoutPolicy = (enabled: boolean) =>
			// @ts-expect-error A runtime flag can enable step-up.
			passkey({ stepUp: { enabled } });
		const withPolicy = (enabled: boolean) =>
			passkey({ stepUp: { enabled, authorizeFirstPasskey } });

		// @ts-expect-error
		expect(() => passkey({ stepUp: { enabled: true } })).toThrow(
			"stepUp.authorizeFirstPasskey is required",
		);
		expect(() => withoutPolicy(true)).toThrow(
			"stepUp.authorizeFirstPasskey is required",
		);
		expect(() => withoutPolicy(false)).not.toThrow();
		expect(() =>
			passkey({
				stepUp: { enabled: true, authorizeFirstPasskey: true as never },
			}),
		).toThrow("stepUp.authorizeFirstPasskey is required");
		expect(() => withPolicy(true)).not.toThrow();
		expect(() => withPolicy(false)).not.toThrow();
		expect(() => passkey({ stepUp: { authorizeFirstPasskey } })).not.toThrow();
	});

	it("does not let a stolen session add a first passkey and confirm with it", async () => {
		const authorizeFirstPasskey = vi.fn(async () => false);
		const { client, cookieSetter, headers, user, requestStepUp, context } =
			await setup({ stepUp: { authorizeFirstPasskey } });

		const options = await client.$fetch("/passkey/generate-register-options", {
			method: "GET",
			headers,
			onResponse: cookieSetter(headers),
		});
		expect(options.error).toMatchObject({
			code: "FIRST_PASSKEY_AUTHORIZATION_REQUIRED",
			status: 403,
		});
		expect(authorizeFirstPasskey).toHaveBeenCalledOnce();
		expect(
			await context.adapter.count({
				model: "passkey",
				where: [{ field: "userId", value: user.id }],
			}),
		).toBe(0);
		expect((await requestStepUp(headers)).error).toMatchObject({
			code: "NO_PASSKEYS_REGISTERED",
		});
	});

	it("passes the user and context to authorizeFirstPasskey", async () => {
		const authorizeFirstPasskey = vi.fn(async () => true);
		const { client, cookieSetter, headers, user, registerPasskey } =
			await setup({ stepUp: { authorizeFirstPasskey } });

		await client.$fetch("/passkey/generate-register-options", {
			method: "GET",
			headers,
			query: { context: "signed-proof" },
			onResponse: cookieSetter(headers),
		});
		expect(authorizeFirstPasskey).toHaveBeenCalledWith(
			expect.objectContaining({
				user: expect.objectContaining({ id: user.id }),
				context: "signed-proof",
			}),
		);

		await registerPasskey(headers);
		const calls = authorizeFirstPasskey.mock.calls.length;
		const second = await client.$fetch<{ stepUp?: unknown }>(
			"/passkey/generate-register-options",
			{ method: "GET", headers, onResponse: cookieSetter(headers) },
		);
		expect(second.data?.stepUp).toBeDefined();
		expect(authorizeFirstPasskey.mock.calls.length).toBe(calls);
	});

	it("skips authorizeFirstPasskey for a registration resolveUser authorizes", async () => {
		const authorizeFirstPasskey = vi.fn(async () => false);
		const { client, cookieSetter } = await setup({
			stepUp: { authorizeFirstPasskey },
			registration: {
				requireSession: false,
				resolveUser: async () => ({ id: "new-user", name: "new-user" }),
			},
		});
		const anonymous = new Headers({ origin: ORIGIN });

		const options = await client.$fetch<{ challenge: string }>(
			"/passkey/generate-register-options",
			{
				method: "GET",
				headers: anonymous,
				onResponse: cookieSetter(anonymous),
			},
		);

		expect(options.error).toBeNull();
		expect(options.data?.challenge).toBeTruthy();
		expect(authorizeFirstPasskey).not.toHaveBeenCalled();
	});

	it("keeps confirmations off by default", async () => {
		const instance = await getTestInstance({
			baseURL: ORIGIN,
			plugins: [passkey()],
		});
		const { headers } = await instance.signInWithUser(
			"test@test.com",
			"test123456",
		);
		headers.set("origin", ORIGIN);

		const options = await instance.client.$fetch(
			"/passkey/generate-step-up-options",
			{ method: "POST", headers, body: {} },
		);

		expect(options.error).toMatchObject({ code: "STEP_UP_NOT_ENABLED" });
	});

	it("rejects confirmations unless stepUp.enabled is set", async () => {
		const { auth, headers, registerPasskey, requestStepUp } = await setup({
			stepUp: { enabled: false },
		});
		const authenticator = await registerPasskey(headers);

		const options = await requestStepUp(headers);

		expect(options.error).toMatchObject({ code: "STEP_UP_NOT_ENABLED" });
		expect(
			await errorCode(
				auth.api.verifyPasskeyStepUp({
					headers,
					body: {
						response: await authenticator.assert("unissued-challenge", {
							origin: ORIGIN,
							userVerified: true,
						}),
					},
				}),
			),
		).toBe("STEP_UP_NOT_ENABLED");
	});

	it("does not confirm with a passkey a fresh session adds", async () => {
		const instance = await setup();
		const { auth, headers, client, cookieSetter, requestStepUp } = instance;
		const owner = await instance.registerPasskey(headers);

		const rogue = await createAuthenticator("localhost");
		const registration = await client.$fetch<{ challenge: string }>(
			"/passkey/generate-register-options",
			{ method: "GET", headers, onResponse: cookieSetter(headers) },
		);
		const added = await client.$fetch("/passkey/verify-registration", {
			method: "POST",
			headers,
			body: {
				response: rogue.register(registration.data!.challenge, {
					origin: ORIGIN,
					userVerified: true,
				}),
			},
		});
		expect(added.error).toMatchObject({ code: "STEP_UP_REQUIRED" });

		const options = await requestStepUp(headers, "close-account");
		expect(options.data?.allowCredentials.map((c) => c.id)).toEqual([owner.id]);
		expect(
			await errorCode(
				auth.api.verifyPasskeyStepUp({
					headers,
					body: {
						response: await rogue.assert(options.data!.challenge, {
							origin: ORIGIN,
							userVerified: true,
						}),
						action: "close-account",
					},
				}),
			),
		).toBe("PASSKEY_NOT_FOUND");
	});

	it("is registered on auth.api with no HTTP route", async () => {
		const { auth } = await setup();
		const endpoint = auth.api.verifyPasskeyStepUp as unknown as {
			path?: string;
		};

		expect(endpoint).toBeTypeOf("function");
		expect(endpoint.path).toBeFalsy();
	});

	it("rejects another user's passkey and leaves its counter unchanged", async () => {
		const {
			auth,
			headers,
			signIn,
			registerPasskey,
			requestStepUp,
			findPasskey,
		} = await setup();
		await registerPasskey(headers);
		await auth.api.signUpEmail({
			body: { email: "other@test.com", password: "test123456", name: "Other" },
		});
		const other = await signIn("other@test.com", "test123456");
		const otherAuthenticator = await registerPasskey(other.headers);

		const options = await requestStepUp(headers);
		const code = await errorCode(
			auth.api.verifyPasskeyStepUp({
				headers,
				body: {
					response: await otherAuthenticator.assert(options.data!.challenge, {
						origin: ORIGIN,
						userVerified: true,
					}),
				},
			}),
		);

		expect(code).toBe("PASSKEY_NOT_FOUND");
		expect((await findPasskey(otherAuthenticator.id))?.counter).toBe(0);
	});

	it("rejects options issued to another session of the same user", async () => {
		const { auth, headers, signIn, registerPasskey, requestStepUp } =
			await setup();
		const authenticator = await registerPasskey(headers);
		const options = await requestStepUp(headers);
		const otherSession = await signIn("test@test.com", "test123456");
		otherSession.headers.set(
			"cookie",
			`${otherSession.headers.get("cookie")}; ${headers
				.get("cookie")!
				.split("; ")
				.filter((c) => c.includes("better-auth-passkey="))
				.join("; ")}`,
		);

		const code = await errorCode(
			auth.api.verifyPasskeyStepUp({
				headers: otherSession.headers,
				body: {
					response: await authenticator.assert(options.data!.challenge, {
						origin: ORIGIN,
						userVerified: true,
					}),
				},
			}),
		);

		expect(code).toBe("CHALLENGE_NOT_FOUND");
	});

	describe("challenge separation", () => {
		it("does not sign in with a step-up challenge", async () => {
			const { client, headers, registerPasskey, requestStepUp } = await setup();
			const authenticator = await registerPasskey(headers);
			const options = await requestStepUp(headers);

			const result = await client.$fetch("/passkey/verify-authentication", {
				method: "POST",
				headers,
				body: {
					response: await authenticator.assert(options.data!.challenge, {
						origin: ORIGIN,
						userVerified: true,
					}),
				},
			});

			expect(result.error).toMatchObject({ code: "CHALLENGE_NOT_FOUND" });
		});

		it("does not confirm an action with a sign-in challenge", async () => {
			const { auth, client, cookieSetter, headers, registerPasskey } =
				await setup();
			const authenticator = await registerPasskey(headers);
			const options = await client.$fetch<{ challenge: string }>(
				"/passkey/generate-authenticate-options",
				{ method: "GET", headers, onResponse: cookieSetter(headers) },
			);

			const code = await errorCode(
				auth.api.verifyPasskeyStepUp({
					headers,
					body: {
						response: await authenticator.assert(options.data!.challenge, {
							origin: ORIGIN,
							userVerified: true,
						}),
					},
				}),
			);

			expect(code).toBe("CHALLENGE_NOT_FOUND");
		});
	});

	describe("action", () => {
		it("rejects a confirmation requested for a different action", async () => {
			const { auth, headers, registerPasskey, requestStepUp } = await setup();
			const authenticator = await registerPasskey(headers);
			const options = await requestStepUp(headers, "change-email");

			const code = await errorCode(
				auth.api.verifyPasskeyStepUp({
					headers,
					body: {
						action: "close-account",
						response: await authenticator.assert(options.data!.challenge, {
							origin: ORIGIN,
							userVerified: true,
						}),
					},
				}),
			);

			expect(code).toBe("STEP_UP_ACTION_MISMATCH");
		});

		it("rejects a confirmation requested without the route's action", async () => {
			const { auth, headers, registerPasskey, requestStepUp } = await setup();
			const authenticator = await registerPasskey(headers);
			const options = await requestStepUp(headers);

			const code = await errorCode(
				auth.api.verifyPasskeyStepUp({
					headers,
					body: {
						action: "close-account",
						response: await authenticator.assert(options.data!.challenge, {
							origin: ORIGIN,
							userVerified: true,
						}),
					},
				}),
			);

			expect(code).toBe("STEP_UP_ACTION_MISMATCH");
		});

		it("accepts a confirmation for the matching action", async () => {
			const { auth, headers, user, registerPasskey, requestStepUp } =
				await setup();
			const authenticator = await registerPasskey(headers);
			const options = await requestStepUp(headers, "close-account");

			const result = await auth.api.verifyPasskeyStepUp({
				headers,
				body: {
					action: "close-account",
					response: await authenticator.assert(options.data!.challenge, {
						origin: ORIGIN,
						userVerified: true,
					}),
				},
			});

			expect(result.userId).toBe(user.id);
		});
	});

	describe("user verification", () => {
		it("rejects an assertion without user verification by default", async () => {
			const { auth, headers, registerPasskey, requestStepUp } = await setup();
			const authenticator = await registerPasskey(headers);
			const options = await requestStepUp(headers);

			const code = await errorCode(
				auth.api.verifyPasskeyStepUp({
					headers,
					body: {
						response: await authenticator.assert(options.data!.challenge, {
							origin: ORIGIN,
							userVerified: false,
						}),
					},
				}),
			);

			expect(code).toBe("AUTHENTICATION_FAILED");
		});

		it("follows stepUp.userVerification", async () => {
			const { auth, headers, registerPasskey, requestStepUp } = await setup({
				stepUp: { userVerification: "preferred" },
			});
			const authenticator = await registerPasskey(headers);
			const options = await requestStepUp(headers);
			expect(options.data?.userVerification).toBe("preferred");

			const result = await auth.api.verifyPasskeyStepUp({
				headers,
				body: {
					response: await authenticator.assert(options.data!.challenge, {
						origin: ORIGIN,
						userVerified: false,
					}),
				},
			});

			expect(result.userVerified).toBe(false);
		});
	});

	describe("afterVerification", () => {
		it("receives the passkey and the requested action", async () => {
			const afterVerification = vi.fn();
			const { auth, headers, user, registerPasskey, requestStepUp } =
				await setup({ stepUp: { afterVerification } });
			const authenticator = await registerPasskey(headers);
			const options = await requestStepUp(headers, "close-account");

			await auth.api.verifyPasskeyStepUp({
				headers,
				body: {
					response: await authenticator.assert(options.data!.challenge, {
						origin: ORIGIN,
						userVerified: true,
					}),
				},
			});

			expect(afterVerification).toHaveBeenCalledOnce();
			expect(afterVerification.mock.calls[0]![0]).toMatchObject({
				action: "close-account",
				passkey: { credentialID: authenticator.id, userId: user.id },
			});
		});

		it("rejects the confirmation and keeps the counter when it throws", async () => {
			const { auth, headers, registerPasskey, requestStepUp, findPasskey } =
				await setup({
					stepUp: {
						afterVerification: () => {
							throw APIError.from("FORBIDDEN", {
								code: "STEP_UP_DENIED",
								message: "Denied",
							});
						},
					},
				});
			const authenticator = await registerPasskey(headers);
			const options = await requestStepUp(headers);

			const code = await errorCode(
				auth.api.verifyPasskeyStepUp({
					headers,
					body: {
						response: await authenticator.assert(options.data!.challenge, {
							origin: ORIGIN,
							userVerified: true,
						}),
					},
				}),
			);

			expect(code).toBe("STEP_UP_DENIED");
			expect((await findPasskey(authenticator.id))?.counter).toBe(0);
		});
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/8071
 */
describe("passkey changes with stepUp.enabled", () => {
	const requestRegistration = async (
		instance: Awaited<ReturnType<typeof setup>>,
		headers: Headers,
	) => {
		const options = await instance.client.$fetch<{
			challenge: string;
			stepUp?: { challenge: string; allowCredentials: { id: string }[] };
		}>("/passkey/generate-register-options", {
			method: "GET",
			headers,
			onResponse: instance.cookieSetter(headers),
		});
		expect(options.error).toBeNull();
		return options.data!;
	};

	const verifyRegistration = (
		instance: Awaited<ReturnType<typeof setup>>,
		headers: Headers,
		body: Record<string, unknown>,
	) =>
		instance.client.$fetch<Passkey>("/passkey/verify-registration", {
			method: "POST",
			headers,
			body,
		});

	const countPasskeys = (
		instance: Awaited<ReturnType<typeof setup>>,
		userId: string,
	) =>
		instance.context.adapter.count({
			model: "passkey",
			where: [{ field: "userId", value: userId }],
		});

	it("adds the first passkey without a confirmation", async () => {
		const instance = await setup();
		const options = await requestRegistration(instance, instance.headers);
		expect(options.stepUp).toBeUndefined();
		const authenticator = await createAuthenticator("localhost");
		const result = await verifyRegistration(instance, instance.headers, {
			response: authenticator.register(options.challenge, {
				origin: ORIGIN,
				userVerified: true,
			}),
		});
		expect(result.error).toBeNull();
	});

	it("rejects another passkey without a confirmation", async () => {
		const instance = await setup();
		await instance.registerPasskey(instance.headers);
		const options = await requestRegistration(instance, instance.headers);
		expect(options.stepUp?.challenge).toBeTruthy();

		const second = await createAuthenticator("localhost");
		const result = await verifyRegistration(instance, instance.headers, {
			response: second.register(options.challenge, {
				origin: ORIGIN,
				userVerified: true,
			}),
		});

		expect(result.error).toMatchObject({ code: "STEP_UP_REQUIRED" });
		expect(await countPasskeys(instance, instance.user.id)).toBe(1);
	});

	it("adds another passkey after an existing one confirms", async () => {
		const instance = await setup();
		const first = await instance.registerPasskey(instance.headers);
		const options = await requestRegistration(instance, instance.headers);
		expect(options.stepUp?.allowCredentials.map((c) => c.id)).toEqual([
			first.id,
		]);

		const second = await createAuthenticator("localhost");
		const result = await verifyRegistration(instance, instance.headers, {
			response: second.register(options.challenge, {
				origin: ORIGIN,
				userVerified: true,
			}),
			stepUp: await first.assert(options.stepUp!.challenge, {
				origin: ORIGIN,
				userVerified: true,
			}),
		});

		expect(result.error).toBeNull();
		expect(await countPasskeys(instance, instance.user.id)).toBe(2);
		expect((await instance.findPasskey(first.id))?.counter).toBe(1);
	});

	it("rejects a confirmation signed over another challenge", async () => {
		const instance = await setup();
		const first = await instance.registerPasskey(instance.headers);
		const options = await requestRegistration(instance, instance.headers);

		const second = await createAuthenticator("localhost");
		const result = await verifyRegistration(instance, instance.headers, {
			response: second.register(options.challenge, {
				origin: ORIGIN,
				userVerified: true,
			}),
			stepUp: await first.assert(options.challenge, {
				origin: ORIGIN,
				userVerified: true,
			}),
		});

		expect(result.error).toMatchObject({ code: "AUTHENTICATION_FAILED" });
		expect(await countPasskeys(instance, instance.user.id)).toBe(1);
	});

	it("rejects a confirmation without user verification", async () => {
		const instance = await setup();
		const first = await instance.registerPasskey(instance.headers);
		const options = await requestRegistration(instance, instance.headers);

		const second = await createAuthenticator("localhost");
		const result = await verifyRegistration(instance, instance.headers, {
			response: second.register(options.challenge, {
				origin: ORIGIN,
				userVerified: true,
			}),
			stepUp: await first.assert(options.stepUp!.challenge, {
				origin: ORIGIN,
				userVerified: false,
			}),
		});

		expect(result.error).toMatchObject({ code: "AUTHENTICATION_FAILED" });
		expect(await countPasskeys(instance, instance.user.id)).toBe(1);
	});

	it("rejects a confirmation from another user's passkey", async () => {
		const instance = await setup();
		await instance.registerPasskey(instance.headers);

		await instance.client.signUp.email({
			email: "other@test.com",
			password: "test123456",
			name: "Other",
		});
		const other = await instance.signIn("other@test.com", "test123456");
		const otherPasskey = await instance.registerPasskey(other.headers);
		const otherCounter = (await instance.findPasskey(otherPasskey.id))?.counter;

		const options = await requestRegistration(instance, instance.headers);
		const second = await createAuthenticator("localhost");
		const result = await verifyRegistration(instance, instance.headers, {
			response: second.register(options.challenge, {
				origin: ORIGIN,
				userVerified: true,
			}),
			stepUp: await otherPasskey.assert(options.stepUp!.challenge, {
				origin: ORIGIN,
				userVerified: true,
			}),
		});

		expect(result.error).toMatchObject({ code: "PASSKEY_NOT_FOUND" });
		expect(await countPasskeys(instance, instance.user.id)).toBe(1);
		expect((await instance.findPasskey(otherPasskey.id))?.counter).toBe(
			otherCounter,
		);
	});

	it("rejects first-passkey options once the user has a passkey", async () => {
		const instance = await setup();
		const staleHeaders = new Headers(instance.headers);
		const stale = await requestRegistration(instance, staleHeaders);
		expect(stale.stepUp).toBeUndefined();
		await instance.registerPasskey(instance.headers);

		const second = await createAuthenticator("localhost");
		const result = await verifyRegistration(instance, staleHeaders, {
			response: second.register(stale.challenge, {
				origin: ORIGIN,
				userVerified: true,
			}),
		});

		expect(result.error).toMatchObject({ code: "STEP_UP_REQUIRED" });
		expect(await countPasskeys(instance, instance.user.id)).toBe(1);
	});

	it("rejects a passkey that afterVerification moves to a user with passkeys", async () => {
		const owner = { id: "" };
		const instance = await setup({
			registration: {
				requireSession: false,
				resolveUser: async () => ({ id: "pre-auth-user", name: "pre-auth" }),
				afterVerification: async () => ({ userId: owner.id }),
			},
		});
		owner.id = instance.user.id;
		await instance.registerPasskey(instance.headers);

		const anonymous = new Headers({ origin: ORIGIN });
		const options = await requestRegistration(instance, anonymous);
		expect(options.stepUp).toBeUndefined();
		const second = await createAuthenticator("localhost");
		const result = await verifyRegistration(instance, anonymous, {
			response: second.register(options.challenge, {
				origin: ORIGIN,
				userVerified: true,
			}),
		});

		expect(result.error).toMatchObject({ code: "STEP_UP_REQUIRED" });
		expect(await countPasskeys(instance, instance.user.id)).toBe(1);
	});

	it("includes stepUp.extensions in the registration confirmation", async () => {
		const instance = await setup({
			stepUp: {
				extensions: { credProps: true },
			},
		});
		await instance.registerPasskey(instance.headers);
		const options = await requestRegistration(instance, instance.headers);
		expect(options.stepUp).toMatchObject({ extensions: { credProps: true } });
	});

	it("passes the add-passkey action to afterVerification", async () => {
		const afterVerification = vi.fn();
		const instance = await setup({
			stepUp: { afterVerification },
		});
		const first = await instance.registerPasskey(instance.headers);
		const options = await requestRegistration(instance, instance.headers);
		const second = await createAuthenticator("localhost");
		const result = await verifyRegistration(instance, instance.headers, {
			response: second.register(options.challenge, {
				origin: ORIGIN,
				userVerified: true,
			}),
			stepUp: await first.assert(options.stepUp!.challenge, {
				origin: ORIGIN,
				userVerified: true,
			}),
		});
		expect(result.error).toBeNull();
		expect(afterVerification).toHaveBeenCalledWith(
			expect.objectContaining({ action: "add-passkey" }),
		);
	});

	it("rejects deleting a passkey without a confirmation", async () => {
		const instance = await setup();
		const first = await instance.registerPasskey(instance.headers);
		const stored = await instance.findPasskey(first.id);

		const result = await instance.client.$fetch("/passkey/delete-passkey", {
			method: "POST",
			headers: instance.headers,
			body: { id: stored!.id },
		});

		expect(result.error).toMatchObject({ code: "STEP_UP_REQUIRED" });
		expect(await instance.findPasskey(first.id)).not.toBeNull();
	});

	it("deletes a passkey after a confirmation for delete-passkey", async () => {
		const instance = await setup();
		const first = await instance.registerPasskey(instance.headers);
		const stored = await instance.findPasskey(first.id);
		const options = await instance.requestStepUp(
			instance.headers,
			"delete-passkey",
		);

		const result = await instance.client.$fetch("/passkey/delete-passkey", {
			method: "POST",
			headers: instance.headers,
			body: {
				id: stored!.id,
				stepUp: await first.assert(options.data!.challenge, {
					origin: ORIGIN,
					userVerified: true,
				}),
			},
		});

		expect(result.error).toBeNull();
		expect(await instance.findPasskey(first.id)).toBeNull();
	});

	it("rejects deleting a passkey with a confirmation for another action", async () => {
		const instance = await setup();
		const first = await instance.registerPasskey(instance.headers);
		const stored = await instance.findPasskey(first.id);
		const options = await instance.requestStepUp(
			instance.headers,
			"close-account",
		);

		const result = await instance.client.$fetch("/passkey/delete-passkey", {
			method: "POST",
			headers: instance.headers,
			body: {
				id: stored!.id,
				stepUp: await first.assert(options.data!.challenge, {
					origin: ORIGIN,
					userVerified: true,
				}),
			},
		});

		expect(result.error).toMatchObject({ code: "STEP_UP_ACTION_MISMATCH" });
		expect(await instance.findPasskey(first.id)).not.toBeNull();
	});

	it("does not ask for a confirmation when step-up is off", async () => {
		const instance = await setup({ stepUp: { enabled: false } });
		await instance.registerPasskey(instance.headers);
		const options = await requestRegistration(instance, instance.headers);
		expect(options.stepUp).toBeUndefined();
		const second = await instance.registerPasskey(instance.headers);
		expect(await countPasskeys(instance, instance.user.id)).toBe(2);
		const stored = await instance.findPasskey(second.id);
		const deleted = await instance.client.$fetch("/passkey/delete-passkey", {
			method: "POST",
			headers: instance.headers,
			body: { id: stored!.id },
		});
		expect(deleted.error).toBeNull();
		expect(await countPasskeys(instance, instance.user.id)).toBe(1);
	});
});
