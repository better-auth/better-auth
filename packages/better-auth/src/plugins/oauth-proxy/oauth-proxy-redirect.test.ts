import { describe, expect, it, vi } from "vitest";
import { getTestInstance } from "../../test-utils/test-instance";
import { oAuthProxy } from ".";

describe("oauth-proxy callback redirect unwrap validation", () => {
	function getCallbackAfterHook(plugin: ReturnType<typeof oAuthProxy>) {
		const hook = plugin.hooks.after.find((entry) =>
			entry.matcher({ path: "/callback/:id" } as Parameters<
				typeof entry.matcher
			>[0]),
		);
		if (!hook) {
			throw new Error("Expected /callback/:id after hook");
		}
		return hook;
	}

	it.each([
		"https://evil.example/phish",
		"//evil.example/phish",
		"javascript:alert(1)",
	])("does not unwrap untrusted callbackURL %s", async (untrustedCallbackURL) => {
		const plugin = oAuthProxy({ productionURL: "https://myapp.com" });
		const { auth } = await getTestInstance({
			baseURL: "https://myapp.com",
			plugins: [plugin],
		});
		const authContext = await auth.$context;
		const afterHook = getCallbackAfterHook(plugin);

		const warn = vi
			.spyOn(authContext.logger, "warn")
			.mockImplementation(() => {});
		const location = `https://myapp.com/api/auth/callback/google/oauth-proxy?callbackURL=${encodeURIComponent(untrustedCallbackURL)}`;

		const { headers } = (await afterHook.handler({
			path: "/callback/:id",
			context: {
				...authContext,
				responseHeaders: new Headers({ location }),
			},
			returnHeaders: true,
		} as unknown as Parameters<typeof afterHook.handler>[0])) as unknown as {
			headers: Headers;
		};

		expect(headers.get("location")).toBeNull();
		expect(warn).toHaveBeenCalled();
		warn.mockRestore();
	});

	it.each([
		"/dashboard",
		"https://myapp.com/dashboard",
	])("unwraps trusted callbackURL %s", async (trustedCallbackURL) => {
		const plugin = oAuthProxy({ productionURL: "https://myapp.com" });
		const { auth } = await getTestInstance({
			baseURL: "https://myapp.com",
			plugins: [plugin],
		});
		const authContext = await auth.$context;
		const afterHook = getCallbackAfterHook(plugin);

		const location = `https://myapp.com/api/auth/callback/google/oauth-proxy?callbackURL=${encodeURIComponent(trustedCallbackURL)}`;

		const { headers } = (await afterHook.handler({
			path: "/callback/:id",
			context: {
				...authContext,
				responseHeaders: new Headers({ location }),
			},
			returnHeaders: true,
		} as unknown as Parameters<typeof afterHook.handler>[0])) as unknown as {
			headers: Headers;
		};

		expect(headers.get("location")).toBe(trustedCallbackURL);
	});
});
