import type { RequestEvent } from "@sveltejs/kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getTestInstance } from "../test-utils/test-instance";
import { isAuthPath, svelteKitHandler } from "./svelte-kit";

describe("svelte-kit integration", () => {
	const origin = "https://example.com";
	afterEach(() => vi.unstubAllEnvs());

	async function handleRequest(
		auth: Parameters<typeof svelteKitHandler>[0]["auth"],
		target: string,
		headers?: HeadersInit,
	) {
		const url = new URL(target);
		return svelteKitHandler({
			auth,
			event: {
				request: new Request(url, headers ? { headers } : undefined),
				url,
			} as RequestEvent,
			resolve: () => new Response("app route"),
			building: false,
		});
	}

	it.each([
		{
			baseURL: origin + "/custom/auth/",
			basePath: "/unused",
			mount: "/custom/auth",
		},
		{ baseURL: origin + "/", basePath: undefined, mount: "/api/auth" },
		{ baseURL: origin, basePath: "/", mount: "" },
		{ baseURL: origin, basePath: "/auth/", mount: "/auth" },
	])(
		"matches configured mounts with origin and segment boundaries ($baseURL, $basePath)",
		({ baseURL, basePath, mount }) => {
			const options = { baseURL, basePath };
			expect(isAuthPath(origin + mount + "/get-session", options)).toBe(true);
			expect(
				isAuthPath("https://other.example" + mount + "/get-session", options),
			).toBe(false);
			if (mount) {
				expect(isAuthPath(origin + mount + "-other/page", options)).toBe(false);
			}
		},
	);

	it("routes embedded mounts to auth and leaves adjacent app routes to SvelteKit", async () => {
		const { auth } = await getTestInstance(
			{ baseURL: origin + "/custom/auth/", basePath: "/unused" },
			{ disableTestUser: true },
		);

		const authResponse = await handleRequest(auth, origin + "/custom/auth/ok");
		expect(authResponse.status).toBe(200);
		expect(await authResponse.json()).toEqual({ ok: true });

		for (const appPath of ["/custom/auth-other/page", "/dashboard"]) {
			const appResponse = await handleRequest(auth, origin + appPath);
			expect(appResponse.status).toBe(200);
			expect(await appResponse.text()).toBe("app route");
		}
	});

	it("leaves application routes to SvelteKit when basePath is empty", async () => {
		const { auth } = await getTestInstance(
			{ baseURL: origin, basePath: "" },
			{ disableTestUser: true },
		);
		const response = await handleRequest(auth, origin + "/dashboard");
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("app route");
	});

	it("uses the environment mount behind a proxy", async () => {
		vi.stubEnv("BETTER_AUTH_URL", origin + "/custom");
		const { auth } = await getTestInstance(
			{ baseURL: undefined },
			{ disableTestUser: true },
		);

		const authResponse = await handleRequest(
			auth,
			"http://localhost:5173/custom/ok",
		);
		expect(await authResponse.json()).toEqual({ ok: true });

		const skippedResponse = await handleRequest(
			auth,
			"http://localhost:5173/api/auth/ok",
		);
		expect(await skippedResponse.text()).toBe("app route");
	});

	it("uses the request mount for dynamic URLs even with a configured environment URL", () => {
		vi.stubEnv("BETTER_AUTH_URL", origin + "/custom");
		const options = {
			baseURL: { allowedHosts: ["example.com"] },
			basePath: "",
		};
		expect(isAuthPath(origin + "/api/auth/get-session", options)).toBe(true);
		expect(isAuthPath(origin + "/custom/get-session", options)).toBe(false);
	});

	it("selects the fallback mount only for hosts outside allowedHosts", () => {
		const options = {
			baseURL: {
				allowedHosts: ["*.example.com"],
				fallback: origin + "/fallback/auth",
			},
			basePath: "/auth",
		};
		expect(isAuthPath("https://preview.example.com/auth/ok", options)).toBe(
			true,
		);
		expect(
			isAuthPath("https://preview.example.com/fallback/auth/ok", options),
		).toBe(false);
		expect(isAuthPath("https://custom.test/fallback/auth/ok", options)).toBe(
			true,
		);
		expect(isAuthPath("https://custom.test/auth/ok", options)).toBe(false);
	});

	it.each([
		{ trustedProxyHeaders: false, mount: "/fallback/auth" },
		{ trustedProxyHeaders: true, mount: "/auth" },
	])(
		"uses the router's mount behind a proxy (trustedProxyHeaders=$trustedProxyHeaders)",
		async ({ trustedProxyHeaders, mount }) => {
			const { auth } = await getTestInstance(
				{
					baseURL: {
						allowedHosts: ["preview.example.com"],
						fallback: origin + "/fallback/auth",
					},
					basePath: "/auth",
					advanced: { trustedProxyHeaders },
				},
				{ disableTestUser: true },
			);
			const response = await handleRequest(
				auth,
				`https://internal.test${mount}/ok`,
				{ "x-forwarded-host": "preview.example.com" },
			);
			expect(await response.json()).toEqual({ ok: true });
		},
	);
});
