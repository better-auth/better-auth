import { describe, expect, it, vi } from "vitest";
import { getTestInstance } from "../test-utils/test-instance";
import { toNextJsHandler } from "./next-js";

/**
 * @see https://github.com/better-auth/better-auth/issues/11910
 */
describe("Next.js basePath", () => {
	it.each(["/dev", "/api"])(
		"restores %s for stripped route URLs",
		async (basePath) => {
			const { auth, testUser } = await getTestInstance({
				basePath: basePath + "/api/auth",
			});
			const { POST } = toNextJsHandler(auth, { basePath });
			const response = await POST(
				new Request("http://localhost:3000/api/auth/sign-in/email", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						email: testUser.email,
						password: testUser.password,
					}),
				}),
			);
			expect(response.status).toBe(200);
			expect((await response.json()).user.email).toBe(testUser.email);
			const { GET } = toNextJsHandler(auth.handler, { basePath });
			const session = await GET(
				new Request("http://localhost:3000/api/auth/get-session", {
					headers: {
						cookie: response.headers.get("set-cookie")!.split(";")[0]!,
					},
				}),
			);
			expect(session.status).toBe(200);
			expect((await session.json()).user.email).toBe(testUser.email);
		},
	);

	it.each(["login", "//login/"])(
		"restores the route configured as %s",
		async (routePath) => {
			const { auth } = await getTestInstance({ basePath: "/app/login" });
			const { GET } = toNextJsHandler(auth, { basePath: "/app", routePath });
			const response = await GET(
				new Request("http://localhost:3000/login/get-session"),
			);
			expect(response.status).toBe(200);
			expect(await response.json()).toBeNull();
		},
	);

	it("only rewrites the configured route and preserves the query", async () => {
		const handler = vi.fn(async (req: Request) => new Response(req.url));
		const { GET } = toNextJsHandler(handler, {
			basePath: "/app",
			routePath: "/login",
		});
		const request = new Request(
			"https://example.org/login/callback/github?state=a%2Bb",
		);
		expect(await (await GET(request)).text()).toBe(
			"https://example.org/app/login/callback/github?state=a%2Bb",
		);
		for (const path of [
			"/app/login/get-session",
			"/login-other",
			"/api/auth",
		]) {
			const other = new Request("https://example.org" + path);
			await GET(other);
			expect(handler.mock.lastCall?.[0]).toBe(other);
		}
		await toNextJsHandler(handler).GET(request);
		expect(handler.mock.lastCall?.[0]).toBe(request);
	});
});
