import { memoryAdapter } from "@better-auth/memory-adapter";
import { afterEach, describe, expect, it, vi } from "vitest";
import { admin } from "../../plugins/admin";
import { getTestInstance } from "../../test-utils/test-instance";

const baseURL = "http://localhost:3000/api/auth";
const sessionTokenCookie = "better-auth.session_token";

type Handler = (request: Request) => Promise<Response>;

/**
 * A browser that keeps the cookies every response sets and expires. A request
 * carries the jar as it is when the request is sent, unless a test supplies
 * the `cookie` header of an earlier request, which models one that is still in
 * flight.
 */
function createBrowser(handler: Handler) {
	const jar = new Map<string, string>();
	const cookieHeader = () =>
		[...jar].map(([name, value]) => `${name}=${value}`).join("; ");

	async function send(
		path: string,
		init?: { method?: "GET" | "POST"; body?: object; cookie?: string },
	) {
		const method = init?.method ?? "GET";
		const response = await handler(
			new Request(`${baseURL}${path}`, {
				method,
				headers: {
					origin: "http://localhost:3000",
					"content-type": "application/json",
					cookie: init?.cookie ?? cookieHeader(),
				},
				body: method === "POST" ? JSON.stringify(init?.body ?? {}) : undefined,
			}),
		);
		for (const header of response.headers.getSetCookie()) {
			const [pair = ""] = header.split(";");
			const separator = pair.indexOf("=");
			const name = pair.slice(0, separator);
			if (/max-age=0/i.test(header)) {
				jar.delete(name);
			} else {
				jar.set(name, pair.slice(separator + 1));
			}
		}
		return response;
	}

	return {
		jar,
		cookieHeader,
		send,
		post: (path: string, body: object = {}) =>
			send(path, { method: "POST", body }),
		async signIn(credentials: { email: string; password: string }) {
			const response = await send("/sign-in/email", {
				method: "POST",
				body: credentials,
			});
			expect(response.status).toBe(200);
		},
		async whoami(): Promise<string | null> {
			const response = await send("/get-session");
			return (await response.json())?.user.email ?? null;
		},
	};
}

/** The names of the cookies a response tells the browser to expire. */
function expiredCookies(response: Response) {
	return response.headers
		.getSetCookie()
		.filter((header) => /max-age=0/i.test(header))
		.map((header) => header.split("=")[0]);
}

const adminOptions = {
	plugins: [admin()],
	databaseHooks: {
		user: {
			create: {
				before: async (user: { name: string }) => ({
					data: {
						...user,
						...(user.name === "Admin" ? { role: "admin" } : {}),
					},
				}),
			},
		},
	},
};

const member = {
	email: "member@test.com",
	password: "password1234",
	name: "Member",
};

/**
 * A response to a request that carries a session its own browser ended must
 * not expire the cookies of the session that browser holds now.
 *
 * @see https://github.com/better-auth/better-auth/issues/11622
 */
describe("late request that carries a session its browser ended", async () => {
	const { auth, testUser } = await getTestInstance(adminOptions, {
		testUser: { name: "Admin" },
	});
	const { user: memberUser } = await auth.api.signUpEmail({ body: member });

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	async function impersonateAndStop() {
		const browser = createBrowser(auth.handler);
		await browser.signIn(testUser);
		const impersonation = await browser.post("/admin/impersonate-user", {
			userId: memberUser.id,
		});
		expect(impersonation.status).toBe(200);
		// The page is impersonating the member when it sends this request.
		expect(await browser.whoami()).toBe(member.email);
		const inFlight = browser.cookieHeader();

		const stop = await browser.post("/admin/stop-impersonating");
		expect(stop.status).toBe(200);
		expect(await browser.whoami()).toBe(testUser.email);
		return { browser, inFlight };
	}

	it("keeps the admin session after /get-session answers a request sent while impersonating", async () => {
		const { browser, inFlight } = await impersonateAndStop();

		const late = await browser.send("/get-session", { cookie: inFlight });

		expect(await late.json()).toBeNull();
		expect(expiredCookies(late)).not.toContain(sessionTokenCookie);
		expect(browser.jar.has(sessionTokenCookie)).toBe(true);
		expect(await browser.whoami()).toBe(testUser.email);
	});

	it("keeps the admin session after a sessionMiddleware endpoint rejects the same request", async () => {
		const { browser, inFlight } = await impersonateAndStop();

		const late = await browser.send("/list-sessions", { cookie: inFlight });

		expect(late.status).toBe(401);
		expect(expiredCookies(late)).not.toContain(sessionTokenCookie);
		expect(await browser.whoami()).toBe(testUser.email);
	});

	it("keeps the session a user signed in to after a request sent before sign-out arrives", async () => {
		const browser = createBrowser(auth.handler);
		await browser.signIn(member);
		const inFlight = browser.cookieHeader();

		const signOut = await browser.post("/sign-out");
		// The sign-out response still expires the cookies it ended.
		expect(expiredCookies(signOut)).toContain(sessionTokenCookie);
		expect(await browser.whoami()).toBeNull();

		await browser.signIn(member);
		expect(await browser.whoami()).toBe(member.email);

		const late = await browser.send("/get-session", { cookie: inFlight });

		expect(await late.json()).toBeNull();
		expect(expiredCookies(late)).not.toContain(sessionTokenCookie);
		expect(await browser.whoami()).toBe(member.email);
	});

	it("still expires the cookies of a session that ended without its browser", async () => {
		const [first, second, third] = [
			createBrowser(auth.handler),
			createBrowser(auth.handler),
			createBrowser(auth.handler),
		] as const;
		await first.signIn(member);
		await second.signIn(member);
		await third.signIn(member);
		// An unrelated sign-out records its own session only.
		await third.post("/sign-out");
		await second.signIn(member);

		const revoke = await second.post("/revoke-other-sessions");
		expect(revoke.status).toBe(200);

		const response = await first.send("/get-session");
		expect(await response.json()).toBeNull();
		expect(expiredCookies(response)).toContain(sessionTokenCookie);
		expect(first.jar.has(sessionTokenCookie)).toBe(false);
		expect(await second.whoami()).toBe(member.email);
	});

	it("keeps the new session when the ended session vanishes while the late request refreshes it", async () => {
		const browser = createBrowser(auth.handler);
		await browser.signIn(member);
		const inFlight = browser.cookieHeader();
		const context = await auth.$context;
		const { session } = (await auth.api.getSession({
			headers: new Headers({ cookie: inFlight }),
		}))!;
		const found = await context.internalAdapter.findSession(session.token);
		await browser.post("/sign-out");
		// Past the update age, so the late request refreshes the session it reads.
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 2 * 24 * 60 * 60 * 1000);
		await browser.signIn(member);
		// The late request read the session before the sign-out deleted it.
		vi.spyOn(context.internalAdapter, "findSession").mockResolvedValueOnce(
			found,
		);

		const late = await browser.send("/get-session", { cookie: inFlight });

		expect(late.status).toBe(401);
		expect(await late.json()).toMatchObject({ code: "FAILED_TO_GET_SESSION" });
		expect(expiredCookies(late)).not.toContain(sessionTokenCookie);
		expect(await browser.whoami()).toBe(member.email);
	});

	it("signs out even when the ended session cannot be recorded", async () => {
		const browser = createBrowser(auth.handler);
		await browser.signIn(member);
		const context = await auth.$context;
		const createVerificationValue = vi
			.spyOn(context.internalAdapter, "createVerificationValue")
			.mockRejectedValueOnce(new Error("database unavailable"));

		const signOut = await browser.post("/sign-out");

		expect(createVerificationValue).toHaveBeenCalledTimes(1);
		expect(signOut.status).toBe(200);
		expect(expiredCookies(signOut)).toContain(sessionTokenCookie);
		expect(await browser.whoami()).toBeNull();
	});

	it("expires the cookies as before when the record lookup fails", async () => {
		const browser = createBrowser(auth.handler);
		await browser.signIn(member);
		const inFlight = browser.cookieHeader();
		await browser.post("/sign-out");
		const context = await auth.$context;
		const findVerificationValue = vi
			.spyOn(context.internalAdapter, "findVerificationValue")
			.mockRejectedValueOnce(new Error("database unavailable"));

		const late = await browser.send("/get-session", { cookie: inFlight });

		expect(findVerificationValue).toHaveBeenCalledTimes(1);
		expect(await late.json()).toBeNull();
		expect(expiredCookies(late)).toContain(sessionTokenCookie);
	});

	it("still expires the cookies once the ended session's lifetime has passed", async () => {
		const { browser, inFlight } = await impersonateAndStop();
		// Impersonation sessions last one hour.
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 61 * 60 * 1000);

		const late = await browser.send("/get-session", { cookie: inFlight });

		expect(await late.json()).toBeNull();
		expect(expiredCookies(late)).toContain(sessionTokenCookie);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11622
 */
describe("late request that carries an ended session across instances", () => {
	it("keeps the admin session when another instance with the same database answers", async () => {
		const database = memoryAdapter({
			user: [],
			session: [],
			account: [],
			verification: [],
		});
		const first = await getTestInstance(
			{ ...adminOptions, database },
			{ testUser: { name: "Admin" } },
		);
		const second = await getTestInstance(
			{ ...adminOptions, database },
			{ disableTestUser: true },
		);
		const { user: memberUser } = await first.auth.api.signUpEmail({
			body: member,
		});
		const firstBrowser = createBrowser(first.auth.handler);
		await firstBrowser.signIn(first.testUser);
		await firstBrowser.post("/admin/impersonate-user", {
			userId: memberUser.id,
		});
		const inFlight = firstBrowser.cookieHeader();
		await firstBrowser.post("/admin/stop-impersonating");

		const secondBrowser = createBrowser(second.auth.handler);
		for (const [name, value] of firstBrowser.jar) {
			secondBrowser.jar.set(name, value);
		}
		const late = await secondBrowser.send("/get-session", { cookie: inFlight });

		expect(await late.json()).toBeNull();
		expect(expiredCookies(late)).not.toContain(sessionTokenCookie);
		expect(await secondBrowser.whoami()).toBe(first.testUser.email);
	});

	it("records the ended session in secondary storage when verification lives there", async () => {
		const store = new Map<string, string>();
		const { auth, testUser } = await getTestInstance(
			{
				...adminOptions,
				secondaryStorage: {
					set: (key, value) => void store.set(key, value),
					get: (key) => store.get(key) ?? null,
					getAndDelete(key) {
						const value = store.get(key) ?? null;
						store.delete(key);
						return value;
					},
					increment(key) {
						const count = Number(store.get(key) ?? 0) + 1;
						store.set(key, String(count));
						return count;
					},
					delete: (key) => void store.delete(key),
				},
			},
			{ testUser: { name: "Admin" } },
		);
		const { user: memberUser } = await auth.api.signUpEmail({ body: member });
		const browser = createBrowser(auth.handler);
		await browser.signIn(testUser);
		await browser.post("/admin/impersonate-user", {
			userId: memberUser.id,
		});
		const inFlight = browser.cookieHeader();
		await browser.post("/admin/stop-impersonating");

		const late = await browser.send("/get-session", { cookie: inFlight });

		expect(await late.json()).toBeNull();
		expect(expiredCookies(late)).not.toContain(sessionTokenCookie);
		expect(await browser.whoami()).toBe(testUser.email);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11622
 */
describe("late request that carries an ended session with cookie cache enabled", async () => {
	const sessionDataCookie = "better-auth.session_data";
	const { auth, testUser } = await getTestInstance(
		{
			...adminOptions,
			session: {
				cookieCache: {
					enabled: true,
					strategy: "compact" as const,
					refreshCache: false,
					maxAge: 60,
				},
			},
		},
		{ testUser: { name: "Admin" } },
	);
	const { user: memberUser } = await auth.api.signUpEmail({ body: member });

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("keeps the session data cookie of the session the browser holds", async () => {
		const browser = createBrowser(auth.handler);
		await browser.signIn(testUser);
		expect(browser.jar.has(sessionDataCookie)).toBe(true);
		await browser.post("/admin/impersonate-user", { userId: memberUser.id });
		expect(await browser.whoami()).toBe(member.email);
		const inFlight = browser.cookieHeader();

		await browser.post("/admin/stop-impersonating");
		const adminCache = browser.jar.get(sessionDataCookie);
		expect(adminCache).toBeDefined();
		expect(await browser.whoami()).toBe(testUser.email);

		// The late request's cached session has expired when it arrives.
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 61_000);

		const late = await browser.send("/get-session", { cookie: inFlight });

		expect(await late.json()).toBeNull();
		expect(expiredCookies(late)).not.toContain(sessionTokenCookie);
		expect(expiredCookies(late)).not.toContain(sessionDataCookie);
		vi.useRealTimers();
		expect(browser.jar.get(sessionDataCookie)).toBe(adminCache);
		expect(await browser.whoami()).toBe(testUser.email);
	});
});
