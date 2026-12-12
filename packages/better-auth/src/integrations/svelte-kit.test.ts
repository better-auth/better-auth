import type { RequestEvent } from "@sveltejs/kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getTestInstance } from "../test-utils/test-instance";
import { isAuthPath, svelteKitHandler } from "./svelte-kit";

describe("isAuthPath", () => {
	const origin = "https://example.com";
	afterEach(() => vi.unstubAllEnvs());

	it.each([
		{
			baseURL: origin + "/custom/auth/",
			basePath: "/unused",
			mount: "/custom/auth",
		},
		{ baseURL: origin + "/", basePath: undefined, mount: "/api/auth" },
		{ baseURL: origin, basePath: "", mount: "/api/auth" },
		{ baseURL: origin, basePath: "/", mount: "" },
	])(
		"matches endpoints on the configured mount ($baseURL, $basePath)",
		({ baseURL, basePath, mount }) => {
			const options = { baseURL, basePath };
			expect(isAuthPath(origin + mount + "/get-session", options)).toBe(true);
			expect(
				isAuthPath("https://other.example" + mount + "/get-session", options),
			).toBe(false);
			if (mount)
				expect(isAuthPath(origin + mount + "-other/page", options)).toBe(false);
		},
	);

	it("leaves application routes to SvelteKit when basePath is empty", async () => {
		const { auth } = await getTestInstance(
			{ baseURL: origin, basePath: "" },
			{ disableTestUser: true },
		);
		const url = new URL("/dashboard", origin);
		const response = await svelteKitHandler({
			auth,
			event: { request: new Request(url), url } as RequestEvent,
			resolve: () => new Response("dashboard"),
			building: false,
		});
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("dashboard");
	});

	it("uses the environment mount behind a proxy", () => {
		vi.stubEnv("BETTER_AUTH_URL", origin + "/custom");
		expect(isAuthPath("http://localhost:5173/custom/get-session", {})).toBe(
			true,
		);
		expect(isAuthPath("http://localhost:5173/api/auth/get-session", {})).toBe(
			false,
		);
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
			const url = new URL(mount + "/ok", "https://internal.test");
			const request = new Request(url, {
				headers: { "x-forwarded-host": "preview.example.com" },
			});
			const response = await svelteKitHandler({
				auth,
				event: { request, url } as RequestEvent,
				resolve: () => new Response("app route"),
				building: false,
			});
			expect(await response.json()).toEqual({ ok: true });
		},
	);
});
