import type { SecondaryStorage } from "@better-auth/core/db";
import { createRateLimitKey, normalizeIP } from "@better-auth/core/utils/ip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getTestInstance } from "../../test-utils/test-instance";
import type { RateLimit } from "../../types";

function createRateLimitSecondaryStorage(
	store: Map<string, string>,
	expirationMap?: Map<string, number>,
): SecondaryStorage {
	return {
		set(key, value, ttl) {
			store.set(key, value);
			if (ttl !== undefined) expirationMap?.set(key, ttl);
		},
		get(key) {
			return store.get(key) || null;
		},
		getAndDelete(key) {
			const value = store.get(key) || null;
			store.delete(key);
			expirationMap?.delete(key);
			return value;
		},
		increment(key, ttl) {
			const existing = store.get(key);
			const current = existing ? (JSON.parse(existing) as RateLimit) : null;
			const count = (current?.count ?? 0) + 1;
			const next: RateLimit = {
				key,
				count,
				lastRequest: Date.now(),
			};
			store.set(key, JSON.stringify(next));
			if (!current && ttl !== undefined) expirationMap?.set(key, ttl);
			return count;
		},
		delete(key) {
			store.delete(key);
			expirationMap?.delete(key);
		},
	};
}

describe("rate-limiter", async () => {
	const { client, testUser } = await getTestInstance({
		rateLimit: {
			enabled: true,
			window: 10,
			max: 20,
		},
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11463
	 */
	it("should send JSON content type for rate limit responses", async () => {
		const { auth } = await getTestInstance(
			{ rateLimit: { enabled: true, window: 10, max: 1 } },
			{ disableTestUser: true },
		);
		const request = () =>
			new Request("http://localhost:3000/api/auth/get-session", {
				headers: { "x-forwarded-for": "203.0.113.114" },
			});

		const first = await auth.handler(request());
		expect(first.status).toBe(200);

		const limited = await auth.handler(request());
		expect(limited.status).toBe(429);
		expect(limited.headers.get("content-type")).toBe("application/json");
		expect(limited.headers.get("x-retry-after")).toBeTruthy();
		expect(await limited.json()).toEqual({
			message: "Too many requests. Please try again later.",
		});
	});

	it("should return 429 after 3 request for sign-in", async () => {
		for (let i = 0; i < 5; i++) {
			const response = await client.signIn.email({
				email: testUser.email,
				password: testUser.password,
			});
			if (i >= 3) {
				expect(response.error?.status).toBe(429);
			} else {
				expect(response.error).toBeNull();
			}
		}
	});

	it("should reset the limit after the window period", async () => {
		vi.useFakeTimers();
		vi.advanceTimersByTime(11000);
		for (let i = 0; i < 5; i++) {
			const res = await client.signIn.email({
				email: testUser.email,
				password: testUser.password,
			});
			if (i >= 3) {
				expect(res.error?.status).toBe(429);
			} else {
				expect(res.error).toBeNull();
			}
		}
	});

	it("should respond the correct retry-after header", async () => {
		vi.useFakeTimers();
		vi.advanceTimersByTime(3000);
		let retryAfter = "";
		await client.signIn.email(
			{
				email: testUser.email,
				password: testUser.password,
			},
			{
				onError(context) {
					retryAfter = context.response.headers.get("X-Retry-After") ?? "";
				},
			},
		);
		expect(retryAfter).toBe("7");
	});

	it("should rate limit based on the path", async () => {
		const signInRes = await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
		});
		expect(signInRes.error?.status).toBe(429);

		const signUpRes = await client.signUp.email({
			email: "new-test@email.com",
			password: testUser.password,
			name: "test",
		});
		expect(signUpRes.error).toBeNull();
	});

	it("non-special-rules limits", async () => {
		for (let i = 0; i < 25; i++) {
			const response = await client.getSession();
			expect(response.error?.status).toBe(i >= 20 ? 429 : undefined);
		}
	});

	it("query params should be ignored", async () => {
		for (let i = 0; i < 25; i++) {
			const response = await client.listSessions({
				fetchOptions: {
					query: {
						"test-query": Math.random().toString(),
					},
				},
			});

			if (i >= 20) {
				expect(response.error?.status).toBe(429);
			} else {
				expect(response.error?.status).toBe(401);
			}
		}
	});
});

describe("atomic concurrent enforcement", () => {
	for (const storage of ["memory", "database"] as const) {
		describe(`${storage} storage`, async () => {
			const { client, testUser } = await getTestInstance({
				rateLimit: {
					enabled: true,
					storage,
					customRules: {
						"/sign-in/email": { window: 10, max: 1 },
					},
				},
			});

			// The memory backend keeps a process-global store shared across test
			// instances. Fake timers let each case advance the clock far past any
			// prior 10s window so it starts from a clean window for this key. Each
			// case advances by a distinct offset so frozen fake clocks across cases
			// never collide on the same instant.
			afterEach(() => {
				vi.useRealTimers();
			});

			it("lets exactly one of two simultaneous requests through", async () => {
				vi.useFakeTimers();
				vi.advanceTimersByTime(120000);
				const [a, b] = await Promise.all([
					client.signIn.email({
						email: testUser.email,
						password: testUser.password,
					}),
					client.signIn.email({
						email: testUser.email,
						password: testUser.password,
					}),
				]);
				const statuses = [a.error?.status, b.error?.status].sort();
				expect(statuses).toEqual([429, undefined]);
			});

			it("resets the count once the window elapses", async () => {
				vi.useFakeTimers();
				vi.advanceTimersByTime(240000);
				// Exhaust the max=1 budget, confirm the next request is blocked.
				const first = await client.signIn.email({
					email: testUser.email,
					password: testUser.password,
				});
				expect(first.error?.status).not.toBe(429);
				const blocked = await client.signIn.email({
					email: testUser.email,
					password: testUser.password,
				});
				expect(blocked.error?.status).toBe(429);

				vi.advanceTimersByTime(11000);
				const allowed = await client.signIn.email({
					email: testUser.email,
					password: testUser.password,
				});
				expect(allowed.error?.status).not.toBe(429);
			});

			it("resets the count at the exact window boundary", async () => {
				vi.useFakeTimers();
				vi.advanceTimersByTime(360000);
				const first = await client.signIn.email({
					email: testUser.email,
					password: testUser.password,
				});
				expect(first.error?.status).not.toBe(429);
				const blocked = await client.signIn.email({
					email: testUser.email,
					password: testUser.password,
				});
				expect(blocked.error?.status).toBe(429);

				vi.advanceTimersByTime(10000);
				const allowed = await client.signIn.email({
					email: testUser.email,
					password: testUser.password,
				});
				expect(allowed.error?.status).not.toBe(429);
			});
		});
	}
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11660
 */
describe.for(["memory", "database"] as const)(
	"%s rate-limit window",
	async (storage) => {
		const { auth } = await getTestInstance(
			{
				rateLimit: {
					enabled: true,
					storage,
					customRules: {
						"/get-session": { window: 10, max: 3 },
					},
				},
			},
			{ disableTestUser: true },
		);
		const start = Date.now();
		const getSessionAt = (offset: number) => {
			vi.setSystemTime(start + offset);
			return auth.handler(
				new Request("http://localhost:3000/api/auth/get-session", {
					headers: { "x-forwarded-for": "203.0.113.115" },
				}),
			);
		};

		afterEach(() => {
			vi.useRealTimers();
		});

		it("does not extend the window on allowed requests", async () => {
			for (const offset of [0, 4_000, 8_000]) {
				expect((await getSessionAt(offset)).status).toBe(200);
			}

			const blocked = await getSessionAt(9_000);
			expect(blocked.status).toBe(429);
			expect(blocked.headers.get("x-retry-after")).toBe("1");

			expect((await getSessionAt(10_000)).status).toBe(200);
		});
	},
);

describe.for(["memory", "database"] as const)(
	"%s rate-limit with an invalid rule window",
	async (storage) => {
		const { auth } = await getTestInstance(
			{
				rateLimit: {
					enabled: true,
					storage,
					customRules: {
						"/get-session": () => ({ window: Number.NaN, max: 2 }),
					},
				},
			},
			{ disableTestUser: true },
		);
		const ip = storage === "memory" ? "203.0.113.117" : "203.0.113.118";
		const start = Date.now();
		const getSessionAt = async (offset: number) => {
			vi.setSystemTime(start + offset);
			const res = await auth.handler(
				new Request("http://localhost:3000/api/auth/get-session", {
					headers: { "x-forwarded-for": ip },
				}),
			);
			return res.status;
		};

		afterEach(() => {
			vi.useRealTimers();
		});

		it("limits with the default window", async () => {
			const statuses: number[] = [];
			for (let i = 0; i < 3; i++) {
				statuses.push(await getSessionAt(0));
			}
			expect(statuses).toEqual([200, 200, 429]);

			// The default window is 10s.
			expect(await getSessionAt(9_999)).toBe(429);
			expect(await getSessionAt(10_000)).toBe(200);
		});
	},
);

/**
 * @see https://github.com/better-auth/better-auth/issues/11660
 */
describe("database rate-limit sweep frequency", async () => {
	const { auth } = await getTestInstance(
		{
			rateLimit: {
				enabled: true,
				storage: "database",
				customRules: {
					"/get-session": { window: 10, max: 1 },
				},
			},
		},
		{ disableTestUser: true },
	);
	const ctx = await auth.$context;
	const start = Date.now();
	const getSessionAt = (offset: number) => {
		vi.setSystemTime(start + offset);
		return auth.handler(
			new Request("http://localhost:3000/api/auth/get-session", {
				headers: { "x-forwarded-for": "203.0.113.116" },
			}),
		);
	};

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("sweeps once per longest window while the key keeps resetting", async () => {
		const deleteMany = vi.spyOn(ctx.adapter, "deleteMany");
		// The longest configured window is the 60s default rule.
		for (const offset of [0, 10_000, 20_000, 30_000, 40_000]) {
			await getSessionAt(offset);
		}
		expect(deleteMany).toHaveBeenCalledOnce();

		await getSessionAt(80_000);
		expect(deleteMany).toHaveBeenCalledTimes(2);
	});

	it("retries at the next reset after a failed sweep", async () => {
		const deleteMany = vi
			.spyOn(ctx.adapter, "deleteMany")
			.mockRejectedValueOnce(new Error("database unavailable"));
		await getSessionAt(140_000);
		await getSessionAt(150_000);
		expect(deleteMany).toHaveBeenCalledTimes(2);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11660
 */
describe("database rate-limit pruning", async () => {
	const { auth } = await getTestInstance(
		{
			rateLimit: {
				enabled: true,
				storage: "database",
				customRules: {
					"/get-session": () => ({ window: 120, max: 3 }),
					"/ok": { window: 10, max: 100 },
				},
			},
		},
		{ disableTestUser: true },
	);
	const ctx = await auth.$context;
	const start = Date.now();
	const requestAt = (offset: number, path: string, ip: string) => {
		vi.setSystemTime(start + offset);
		return auth.handler(
			new Request(`http://localhost:3000/api/auth${path}`, {
				headers: { "x-forwarded-for": ip },
			}),
		);
	};
	const countRows = async () =>
		(await ctx.adapter.findMany({ model: "rateLimit" })).length;

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("keeps a longer dynamic window that another path's sweep runs past", async () => {
		await requestAt(0, "/ok", "203.0.113.120");
		for (const offset of [0, 30_000, 50_000]) {
			await requestAt(offset, "/get-session", "203.0.113.121");
		}
		const blocked = await requestAt(55_000, "/get-session", "203.0.113.121");
		expect(blocked.status).toBe(429);

		const deleteMany = vi.spyOn(ctx.adapter, "deleteMany");
		await requestAt(70_000, "/ok", "203.0.113.120");
		expect(deleteMany).toHaveBeenCalledOnce();

		const res = await requestAt(71_000, "/get-session", "203.0.113.121");
		expect(res.status).toBe(429);
	});

	it("deletes rows a sweep interval after their window ends", async () => {
		await requestAt(1_000_000, "/ok", "203.0.113.122");
		await requestAt(1_000_000, "/ok", "203.0.113.123");

		await requestAt(1_071_000, "/ok", "203.0.113.123");
		expect(await countRows()).toBe(1);
	});

	it("ignores rows the previous version writes on the bare key", async () => {
		const ip = "203.0.113.124";
		for (let i = 0; i < 3; i++) {
			await requestAt(2_000_000, "/get-session", ip);
		}
		await ctx.adapter.create({
			model: "rateLimit",
			data: {
				key: createRateLimitKey(ip, "/get-session"),
				count: 1,
				lastRequest: start + 2_000_000,
			},
		});

		const res = await requestAt(2_001_000, "/get-session", ip);
		expect(res.status).toBe(429);
	});

	it("keeps rows the previous version still uses until the longest window passes", async () => {
		const legacyKey = createRateLimitKey("203.0.113.125", "/get-session");
		await requestAt(3_000_000, "/ok", "203.0.113.126");
		await ctx.adapter.create({
			model: "rateLimit",
			data: { key: legacyKey, count: 1, lastRequest: start + 3_000_000 },
		});
		const findLegacyRow = () =>
			ctx.adapter.findOne({
				model: "rateLimit",
				where: [{ field: "key", value: legacyKey }],
			});

		const deleteMany = vi.spyOn(ctx.adapter, "deleteMany");
		await requestAt(3_011_000, "/ok", "203.0.113.126");
		expect(deleteMany).toHaveBeenCalledOnce();
		expect(await findLegacyRow()).not.toBeNull();

		await requestAt(3_080_000, "/ok", "203.0.113.126");
		expect(await findLegacyRow()).toBeNull();
	});
});

describe("database rate-limit cleanup scheduling", async () => {
	const { auth, client } = await getTestInstance({
		rateLimit: {
			enabled: true,
			storage: "database",
			window: 10,
			max: 20,
		},
	});
	const ctx = await auth.$context;

	afterEach(() => {
		vi.useRealTimers();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10618
	 */
	it("awaits expired row cleanup when no background handler is configured", async () => {
		await client.getSession();
		vi.setSystemTime(Date.now() + 11_000);

		let releaseCleanup = () => {};
		const cleanupGate = new Promise<void>((resolve) => {
			releaseCleanup = resolve;
		});
		const originalDeleteMany = ctx.adapter.deleteMany.bind(ctx.adapter);
		const deleteMany = vi
			.spyOn(ctx.adapter, "deleteMany")
			.mockImplementation(async (data) => {
				await cleanupGate;
				return originalDeleteMany(data);
			});

		let requestSettled = false;
		const request = client.getSession().finally(() => {
			requestSettled = true;
		});

		let settledBeforeCleanup: boolean;
		try {
			await vi.waitFor(() => expect(deleteMany).toHaveBeenCalledOnce());
			await Promise.resolve();
			settledBeforeCleanup = requestSettled;
		} finally {
			releaseCleanup();
			deleteMany.mockRestore();
		}

		await request;
		expect(settledBeforeCleanup).toBe(false);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11519
 */
describe("database rate-limit with a string lastRequest", async () => {
	const { auth, client, testUser } = await getTestInstance({
		rateLimit: {
			enabled: true,
			storage: "database",
			customRules: {
				"/sign-in/email": { window: 60, max: 1 },
			},
		},
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("should respond with the remaining seconds in the retry-after header", async () => {
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		// node-postgres returns `int8` columns as strings by default.
		const { adapter } = await auth.$context;
		const findMany = adapter.findMany.bind(adapter);
		vi.spyOn(adapter, "findMany").mockImplementation(async (args) => {
			const rows = await findMany(args);
			if (args.model !== "rateLimit") return rows;
			return rows.map((row) => ({
				...(row as RateLimit),
				lastRequest: String((row as RateLimit).lastRequest),
			})) as typeof rows;
		});

		const first = await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
		});
		expect(first.error).toBeNull();

		clock.mockReturnValue(now + 1_001);
		let retryAfter = "";
		const blocked = await client.signIn.email(
			{
				email: testUser.email,
				password: testUser.password,
			},
			{
				onError(context) {
					retryAfter = context.response.headers.get("X-Retry-After") ?? "";
				},
			},
		);
		expect(blocked.error?.status).toBe(429);
		expect(retryAfter).toBe("59");
	});
});

describe("custom rate limiting storage", async () => {
	const store = new Map<string, string>();
	const expirationMap = new Map<string, number>();
	const { client, testUser } = await getTestInstance({
		rateLimit: {
			enabled: true,
		},
		secondaryStorage: createRateLimitSecondaryStorage(store, expirationMap),
	});

	it("should use custom storage", async () => {
		await client.getSession();
		expect(store.size).toBe(3);
		let lastRequest = Date.now();
		for (let i = 0; i < 4; i++) {
			const response = await client.signIn.email({
				email: testUser.email,
				password: testUser.password,
			});
			const rateLimitData: RateLimit = JSON.parse(
				store.get("127.0.0.1|/sign-in/email") ?? "{}",
			);
			expect(rateLimitData.lastRequest).toBeGreaterThanOrEqual(lastRequest);
			lastRequest = rateLimitData.lastRequest;
			if (i >= 3) {
				expect(response.error?.status).toBe(429);
			} else {
				expect(response.error).toBeNull();
			}
			expect(rateLimitData.count).toBe(i + 1);
			const rateLimitExp = expirationMap.get("127.0.0.1|/sign-in/email");
			expect(rateLimitExp).toBe(10);
		}
	});
});

describe("should work with custom rules", async () => {
	const { client, testUser } = await getTestInstance({
		rateLimit: {
			enabled: true,
			storage: "database",
			customRules: {
				"/sign-in/*": {
					window: 10,
					max: 2,
				},
				"/sign-up/email": {
					window: 10,
					max: 3,
				},
				"/get-session": false,
			},
		},
	});

	it("should use custom rules", async () => {
		for (let i = 0; i < 4; i++) {
			const response = await client.signIn.email({
				email: testUser.email,
				password: testUser.password,
			});
			if (i >= 2) {
				expect(response.error?.status).toBe(429);
			} else {
				expect(response.error).toBeNull();
			}
		}

		for (let i = 0; i < 5; i++) {
			const response = await client.signUp.email({
				email: `${Math.random()}@test.com`,
				password: testUser.password,
				name: "test",
			});
			if (i >= 3) {
				expect(response.error?.status).toBe(429);
			} else {
				expect(response.error).toBeNull();
			}
		}
	});

	it("should use default rules if custom rules are not defined", async () => {
		for (let i = 0; i < 5; i++) {
			const response = await client.getSession();
			if (i >= 20) {
				expect(response.error?.status).toBe(429);
			} else {
				expect(response.error).toBeNull();
			}
		}
	});

	it("should not rate limit if custom rule is false", async () => {
		let i = 0;
		let response = null;
		for (; i < 110; i++) {
			response = await client.getSession().then((res) => res.error);
		}
		expect(response).toBeNull();
		expect(i).toBe(110);
	});
});

describe("should work in development/test environment", () => {
	const LOCALHOST_IP = "127.0.0.1";
	const REQUEST_PATH = "/sign-in/email";

	let originalNodeEnv: string | undefined;
	beforeEach(() => {
		originalNodeEnv = process.env.NODE_ENV;
	});
	afterEach(() => {
		process.env.NODE_ENV = originalNodeEnv;
		vi.unstubAllEnvs();
	});

	it("should work in development environment", async () => {
		vi.stubEnv("NODE_ENV", "development");

		const store = new Map<string, string>();
		const { client, testUser } = await getTestInstance({
			rateLimit: {
				enabled: true,
				window: 10,
				max: 3,
			},
			secondaryStorage: createRateLimitSecondaryStorage(store),
		});

		for (let i = 0; i < 4; i++) {
			const response = await client.signIn.email({
				email: testUser.email,
				password: testUser.password,
			});

			if (i >= 3) {
				expect(response.error?.status).toBe(429);
			} else {
				expect(response.error).toBeNull();
			}
		}

		const signInKeys = Array.from(store.keys()).filter((key) =>
			key.endsWith(REQUEST_PATH),
		);

		expect(signInKeys.length).toBeGreaterThan(0);
		expect(signInKeys[0]).toBe(`${LOCALHOST_IP}|${REQUEST_PATH}`);
	});

	it("should work in test environment", async () => {
		vi.stubEnv("NODE_ENV", "test");

		const store = new Map<string, string>();
		const { client, testUser } = await getTestInstance({
			rateLimit: {
				enabled: true,
				window: 10,
				max: 3,
			},
			secondaryStorage: createRateLimitSecondaryStorage(store),
		});

		for (let i = 0; i < 4; i++) {
			const response = await client.signIn.email({
				email: testUser.email,
				password: testUser.password,
			});

			if (i >= 3) {
				expect(response.error?.status).toBe(429);
			} else {
				expect(response.error).toBeNull();
			}
		}

		const signInKeys = Array.from(store.keys()).filter((key) =>
			key.endsWith(REQUEST_PATH),
		);

		expect(signInKeys.length).toBeGreaterThan(0);
		expect(signInKeys[0]).toBe(`${LOCALHOST_IP}|${REQUEST_PATH}`);
	});
});

describe("missing client IP warning", () => {
	const warningMessage =
		"Rate limiting could not determine a client IP and is falling back to a " +
		"single shared per-path bucket. Ensure your runtime forwards a trusted " +
		"client IP header, then set `advanced.ipAddress.ipAddressHeaders` or " +
		"`advanced.ipAddress.trustedProxies` so the address can be resolved.";

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.resetModules();
	});

	it("should point users to ipAddressHeaders and trustedProxies when no client IP is available outside dev/test", async () => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("TEST", "false");
		vi.resetModules();

		const { getTestInstance: getTestInstanceReloaded } = await import(
			"../../test-utils/test-instance"
		);
		const log = vi.fn();
		const { client } = await getTestInstanceReloaded({
			rateLimit: {
				enabled: true,
				window: 10,
				max: 3,
			},
			logger: {
				level: "warn",
				log,
			},
		});

		const response = await client.getSession();

		expect(response.error?.status).not.toBe(429);
		expect(log).toHaveBeenCalledOnce();
		expect(log).toHaveBeenCalledWith("warn", warningMessage);
	});

	it("should fail closed and still enforce the limit when no client IP is available", async () => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("TEST", "false");
		vi.resetModules();

		const { getTestInstance: getTestInstanceReloaded } = await import(
			"../../test-utils/test-instance"
		);
		const { client } = await getTestInstanceReloaded({
			rateLimit: {
				enabled: true,
				window: 10,
				max: 3,
			},
		});

		// With no derivable client IP, requests share one per-path bucket and
		// must still be limited rather than skipped (the previous fail-open let a
		// client omit the IP header to bypass rate limiting entirely).
		let limited = false;
		for (let i = 0; i < 6; i++) {
			const res = await client.getSession();
			if (res.error?.status === 429) {
				limited = true;
				break;
			}
		}
		expect(limited).toBe(true);
	});
});

describe("forwarded IP chains", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.resetModules();
	});

	it("should not key limits by untrusted forwarded chain entries", async () => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("TEST", "false");
		vi.resetModules();

		const store = new Map<string, string>();
		const { getTestInstance: getTestInstanceReloaded } = await import(
			"../../test-utils/test-instance"
		);
		const { client, testUser } = await getTestInstanceReloaded({
			rateLimit: {
				enabled: true,
				window: 10,
				max: 20,
			},
			secondaryStorage: createRateLimitSecondaryStorage(store),
		});

		for (let i = 0; i < 4; i++) {
			const response = await client.signIn.email({
				email: testUser.email,
				password: testUser.password,
				fetchOptions: {
					headers: {
						"x-forwarded-for": `198.51.100.${i + 20}, 10.0.0.5`,
					},
				},
			});

			if (i >= 3) {
				expect(response.error?.status).toBe(429);
			} else {
				expect(response.error).toBeNull();
			}
		}

		expect(store.has("no-trusted-ip|/sign-in/email")).toBe(true);
	});

	it("should key the real client when trusted proxies are configured", async () => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("TEST", "false");
		vi.resetModules();

		const store = new Map<string, string>();
		const { getTestInstance: getTestInstanceReloaded } = await import(
			"../../test-utils/test-instance"
		);
		const { client, testUser } = await getTestInstanceReloaded({
			rateLimit: {
				enabled: true,
				window: 10,
				max: 20,
			},
			advanced: {
				ipAddress: {
					trustedProxies: ["10.0.0.0/8"],
				},
			},
			secondaryStorage: createRateLimitSecondaryStorage(store),
		});

		// `<rotating spoofed>, <real client>, <trusted proxy>`: spoofed rotation
		// cannot escape the bucket keyed by the constant real client.
		for (let i = 0; i < 4; i++) {
			const response = await client.signIn.email({
				email: testUser.email,
				password: testUser.password,
				fetchOptions: {
					headers: {
						"x-forwarded-for": `203.0.113.${i + 20}, 198.51.100.10, 10.0.0.5`,
					},
				},
			});

			if (i >= 3) {
				expect(response.error?.status).toBe(429);
			} else {
				expect(response.error).toBeNull();
			}
		}

		expect(store.has("198.51.100.10|/sign-in/email")).toBe(true);
		expect(store.has("no-trusted-ip|/sign-in/email")).toBe(false);
	});
});

describe("IPv6 address normalization and rate limiting", () => {
	it("should normalize IPv6 addresses to canonical form", () => {
		// All these representations of the same IPv6 address should normalize to the same value
		const representations = [
			"2001:db8::1",
			"2001:DB8::1",
			"2001:0db8::1",
			"2001:db8:0::1",
			"2001:0db8:0:0:0:0:0:1",
		];

		const normalized = representations.map((ip) => normalizeIP(ip));
		const uniqueValues = new Set(normalized);

		// All should normalize to the same value
		expect(uniqueValues.size).toBe(1);
		expect(normalized[0]).toBe("2001:0db8:0000:0000:0000:0000:0000:0000");
	});

	it("should convert IPv4-mapped IPv6 to IPv4", () => {
		const ipv4Mapped = [
			"::ffff:192.0.2.1",
			"::FFFF:192.0.2.1",
			"::ffff:c000:0201", // hex-encoded
		];

		const normalized = ipv4Mapped.map((ip) => normalizeIP(ip));

		// All should normalize to the same IPv4 address
		normalized.forEach((ip) => {
			expect(ip).toBe("192.0.2.1");
		});
	});

	it("should support IPv6 subnet rate limiting", () => {
		// Simulate attacker rotating through IPv6 addresses in their /64 allocation
		const attackIPs = [
			"2001:db8:abcd:1234:0000:0000:0000:0001",
			"2001:db8:abcd:1234:1111:2222:3333:4444",
			"2001:db8:abcd:1234:ffff:ffff:ffff:ffff",
		];

		const normalized = attackIPs.map((ip) =>
			normalizeIP(ip, { ipv6Subnet: 64 }),
		);

		// All should map to same /64 subnet
		const uniqueValues = new Set(normalized);
		expect(uniqueValues.size).toBe(1);
		expect(normalized[0]).toBe("2001:0db8:abcd:1234:0000:0000:0000:0000");
	});

	it("should rate limit different IPv6 subnets separately", () => {
		// Different /64 subnets should have separate rate limits
		const subnet1IPs = ["2001:db8:abcd:1111::1", "2001:db8:abcd:1111::2"];
		const subnet2IPs = ["2001:db8:abcd:2222::1", "2001:db8:abcd:2222::2"];

		const normalized1 = subnet1IPs.map((ip) =>
			normalizeIP(ip, { ipv6Subnet: 64 }),
		);
		const normalized2 = subnet2IPs.map((ip) =>
			normalizeIP(ip, { ipv6Subnet: 64 }),
		);

		// Same subnet should normalize to same value
		expect(normalized1[0]).toBe(normalized1[1]);
		expect(normalized2[0]).toBe(normalized2[1]);

		// Different subnets should normalize to different values
		expect(normalized1[0]).not.toBe(normalized2[0]);
	});

	it("should handle localhost IPv6 addresses", () => {
		expect(normalizeIP("::1")).toBe("0000:0000:0000:0000:0000:0000:0000:0000");
	});

	it("should handle link-local IPv6 addresses", () => {
		const linkLocal = normalizeIP("fe80::1");
		expect(linkLocal).toBe("fe80:0000:0000:0000:0000:0000:0000:0000");
	});

	it("IPv6 subnet should not affect IPv4 addresses", () => {
		const ipv4 = "192.168.1.1";
		const normalized = normalizeIP(ipv4, { ipv6Subnet: 64 });
		expect(normalized).toBe(ipv4);
	});
});
