import { afterEach, describe, expect, it, vi } from "vitest";

describe("tanstack-start integration", () => {
	const setCookie = vi.fn();
	const loadServerModule = vi.fn(() => ({ setCookie }));

	afterEach(() => {
		vi.clearAllMocks();
		vi.resetModules();
		vi.doUnmock("@tanstack/react-start/server");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/13647
	 */
	it("should load the TanStack Start server module with the plugin", async () => {
		vi.doMock("@tanstack/react-start/server", loadServerModule);

		await import("./tanstack-start");

		expect(loadServerModule).toHaveBeenCalledOnce();
	});

	it("should set the session cookie on the TanStack Start response", async () => {
		vi.doMock("@tanstack/react-start/server", loadServerModule);
		const [{ getTestInstance }, { tanstackStartCookies }] = await Promise.all([
			import("../test-utils/test-instance"),
			import("./tanstack-start"),
		]);
		const { auth, testUser } = await getTestInstance({
			plugins: [tanstackStartCookies()],
		});
		setCookie.mockClear();

		const { token } = await auth.api.signInEmail({
			body: { email: testUser.email, password: testUser.password },
		});

		expect(setCookie).toHaveBeenCalledWith(
			"better-auth.session_token",
			expect.stringContaining(token),
			expect.objectContaining({ httpOnly: true, path: "/" }),
		);
	});
});
