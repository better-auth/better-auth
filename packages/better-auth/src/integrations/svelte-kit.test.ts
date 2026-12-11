import { afterEach, describe, expect, it, vi } from "vitest";
import { isAuthPath } from "./svelte-kit";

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
		{ baseURL: origin, basePath: "", mount: "" },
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
});
