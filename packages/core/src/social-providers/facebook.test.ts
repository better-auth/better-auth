import { SignJWT } from "jose";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@better-fetch/fetch", () => ({
	betterFetch: vi.fn(),
}));

import { betterFetch } from "@better-fetch/fetch";

import { verifyProviderIdToken } from "../oauth2/verify-id-token";
import { facebook } from "./facebook";

const mockedBetterFetch = vi.mocked(betterFetch);

const options = {
	clientId: "fb-app",
	clientSecret: "fb-secret",
};

function debugTokenResponse(data: {
	is_valid?: boolean;
	app_id?: string;
	user_id?: string;
}) {
	return { data: { data }, error: null } as Awaited<
		ReturnType<typeof betterFetch>
	>;
}

function profileResponse(profile: Record<string, unknown>) {
	return { data: profile, error: null } as Awaited<
		ReturnType<typeof betterFetch>
	>;
}

function fbProfile(id: string, email = `${id}@example.com`) {
	return {
		id,
		name: `User ${id}`,
		email,
		picture: {
			data: { url: "https://x", height: 100, width: 100, is_silhouette: false },
		},
	};
}

function mockGraphResponses(responses: {
	debug?: ReturnType<typeof debugTokenResponse>;
	debugCalls?: number;
	me?: ReturnType<typeof profileResponse>;
}) {
	const graphFetch = vi.when(mockedBetterFetch, { onUnmatched: "throw" });
	if (responses.debug) {
		graphFetch
			.calledWith("https://graph.facebook.com/debug_token", expect.anything())
			.thenResolve(responses.debug, { times: responses.debugCalls ?? 1 });
	}
	if (responses.me) {
		graphFetch
			.calledWith(
				"https://graph.facebook.com/me?fields=id,name,email,picture",
				expect.anything(),
			)
			.thenResolve(responses.me, { times: 1 });
	}
	return graphFetch;
}

describe("facebook.getUserInfo (opaque access token)", () => {
	beforeEach(() => {
		mockedBetterFetch.mockReset();
	});

	it("returns the profile for a token bound to the configured app", async () => {
		const graphFetch = mockGraphResponses({
			debug: debugTokenResponse({
				is_valid: true,
				app_id: "fb-app",
				user_id: "u1",
			}),
			me: profileResponse(fbProfile("u1")),
		});
		const provider = facebook(options);
		const res = await provider.getUserInfo({
			accessToken: "opaque-access-token",
		} as any);
		expect(res?.user).not.toHaveProperty("id");
		expect(res?.user.email).toBe("u1@example.com");
		expect(graphFetch).toHaveBeenExhausted();
		expect(typeof provider.accountSubject).toBe("function");
		if (typeof provider.accountSubject !== "function" || !res) return;
		expect(
			await provider.accountSubject({
				tokens: { accessToken: "opaque-access-token" },
				profile: res.data,
			}),
		).toBe("u1");
	});

	it("rejects a token issued to a different app (token substitution)", async () => {
		const graphFetch = mockGraphResponses({
			debug: debugTokenResponse({
				is_valid: true,
				app_id: "someone-elses-app",
				user_id: "other-user",
			}),
		});
		const provider = facebook(options);
		const res = await provider.getUserInfo({
			accessToken: "foreign-app-token",
		} as any);
		expect(res).toBeNull();
		expect(graphFetch).toHaveBeenExhausted();
	});

	it("rejects when the profile id does not match the validated token", async () => {
		const graphFetch = mockGraphResponses({
			debug: debugTokenResponse({
				is_valid: true,
				app_id: "fb-app",
				user_id: "u1",
			}),
			me: profileResponse(fbProfile("a-different-user")),
		});
		const provider = facebook(options);
		const res = await provider.getUserInfo({
			accessToken: "opaque-access-token",
		} as any);
		expect(res).toBeNull();
		expect(graphFetch).toHaveBeenExhausted();
	});

	it("rejects when no access token is supplied", async () => {
		const provider = facebook(options);
		const res = await provider.getUserInfo({} as any);
		expect(res).toBeNull();
		expect(mockedBetterFetch).not.toHaveBeenCalled();
	});
});

describe("facebook custom getUserInfo on client id_token sign-in", () => {
	const expectDebugTokenInput = (inputToken: string) =>
		expect(mockedBetterFetch).toHaveBeenCalledWith(
			"https://graph.facebook.com/debug_token",
			expect.objectContaining({
				query: expect.objectContaining({ input_token: inputToken }),
			}),
		);

	beforeEach(() => {
		mockedBetterFetch.mockReset();
	});

	it("does not resolve identity from an access token issued to another app", async () => {
		mockGraphResponses({
			debug: debugTokenResponse({
				is_valid: true,
				app_id: "someone-elses-app",
				user_id: "victim",
			}),
		});
		const getUserInfo = vi.fn().mockResolvedValue({
			user: { email: "victim@example.com", emailVerified: true },
			data: fbProfile("victim"),
		});
		const provider = facebook({ ...options, getUserInfo });

		const res = await provider.getUserInfo({
			idToken: "placeholder",
			accessToken: "foreign-app-token",
		});

		expect(res).toBeNull();
		expectDebugTokenInput("foreign-app-token");
		expect(getUserInfo).not.toHaveBeenCalled();
	});

	it.each([undefined, ""])(
		"checks the opaque id token when the access token is %j",
		async (accessToken) => {
			mockGraphResponses({
				debug: debugTokenResponse({
					is_valid: true,
					app_id: "someone-elses-app",
					user_id: "victim",
				}),
			});
			const getUserInfo = vi.fn();
			const provider = facebook({ ...options, getUserInfo });

			const res = await provider.getUserInfo({
				idToken: "foreign-app-token",
				accessToken,
			});

			expect(res).toBeNull();
			expectDebugTokenInput("foreign-app-token");
			expect(getUserInfo).not.toHaveBeenCalled();
		},
	);

	it("does not trust a foreign access token sent alongside a signed id token", async () => {
		mockGraphResponses({
			debug: debugTokenResponse({
				is_valid: true,
				app_id: "someone-elses-app",
				user_id: "victim",
			}),
		});
		const getUserInfo = vi.fn();
		const provider = facebook({ ...options, getUserInfo });

		const res = await provider.getUserInfo({
			idToken: "header.payload.signature",
			accessToken: "foreign-app-token",
		});

		expect(res).toBeNull();
		expectDebugTokenInput("foreign-app-token");
		expect(getUserInfo).not.toHaveBeenCalled();
	});

	it("passes a signed id token without an access token straight to a custom getUserInfo", async () => {
		mockGraphResponses({});
		const getUserInfo = vi.fn().mockResolvedValue({
			user: { email: "u1@example.com", emailVerified: false },
			data: { sub: "u1" },
		});
		const provider = facebook({ ...options, getUserInfo });

		const idToken = await new SignJWT({ sub: "u1" })
			.setProtectedHeader({ alg: "HS256" })
			.sign(new Uint8Array(32));
		expect(await provider.getUserInfo({ idToken })).not.toBeNull();

		expect(getUserInfo).toHaveBeenCalledOnce();
	});

	it.each(["u1", "u2"])(
		"binds the verified JWT subject to Graph user %s",
		async (userId) => {
			mockGraphResponses({
				debug: debugTokenResponse({
					is_valid: true,
					app_id: "fb-app",
					user_id: userId,
				}),
			});
			const idToken = await new SignJWT({ sub: "u1" })
				.setProtectedHeader({ alg: "HS256" })
				.sign(new Uint8Array(32));
			const provider = facebook(options);
			const result = await provider.getUserInfo({
				idToken,
				accessToken: "graph-access",
			});
			expect(result?.data).toEqual(userId === "u1" ? { sub: "u1" } : undefined);
			expectDebugTokenInput("graph-access");
			expect(mockedBetterFetch).toHaveBeenCalledOnce();
		},
	);

	it("rejects a custom profile that disagrees with the Graph subject", async () => {
		mockGraphResponses({
			debug: debugTokenResponse({
				is_valid: true,
				app_id: "fb-app",
				user_id: "u1",
			}),
		});
		const provider = facebook({
			...options,
			getUserInfo: async () => ({
				user: {
					name: "Profile",
					email: "u2@example.com",
					emailVerified: false,
				},
				data: fbProfile("u2"),
			}),
		});
		expect(
			await provider.getUserInfo({ accessToken: "graph-access" }),
		).toBeNull();
	});

	it.each([
		["other-app", "u1"],
		["fb-app", "u2"],
	])(
		"rejects a second opaque credential for app %s and user %s",
		async (appId, userId) => {
			mockedBetterFetch.mockImplementation(async (_url, init) => {
				const isAccessToken = init?.query?.input_token === "graph-access";
				return debugTokenResponse({
					is_valid: true,
					app_id: isAccessToken ? "fb-app" : appId,
					user_id: isAccessToken ? "u1" : userId,
				});
			});
			const getUserInfo = vi.fn().mockResolvedValue({
				user: { email: "u1@example.com" },
				data: fbProfile("u1"),
			});
			const provider = facebook({ ...options, getUserInfo });
			expect(
				await provider.getUserInfo({
					accessToken: "graph-access",
					idToken: "graph-id",
				}),
			).toBeNull();
			expectDebugTokenInput("graph-access");
			expectDebugTokenInput("graph-id");
			expect(getUserInfo).not.toHaveBeenCalled();
		},
	);

	it("passes two Graph credentials bound to the same app and subject", async () => {
		mockGraphResponses({
			debugCalls: 2,
			debug: debugTokenResponse({
				is_valid: true,
				app_id: "fb-app",
				user_id: "u1",
			}),
		});
		const getUserInfo = vi.fn().mockResolvedValue({
			user: { email: "u1@example.com", emailVerified: true },
			data: fbProfile("u1"),
		});
		const provider = facebook({ ...options, getUserInfo });

		await expect(verifyProviderIdToken(provider, "placeholder")).resolves.toBe(
			true,
		);
		await provider.getUserInfo({
			idToken: "placeholder",
			accessToken: "opaque-access-token",
		});

		expectDebugTokenInput("opaque-access-token");
		expectDebugTokenInput("placeholder");
		expect(getUserInfo).toHaveBeenCalledOnce();
	});
});
