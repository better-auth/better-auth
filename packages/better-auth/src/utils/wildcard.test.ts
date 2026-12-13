import { describe, expect, it } from "vitest";
import { wildcardMatch } from "./wildcard";

describe("wildcardMatch", () => {
	it.for([
		["*.example.com", "api.example.com", true],
		["*.example.com", "api.app.example.com", true],
		["*.example.com", "example.com", false],
		["http://*.example.com", "http://api.app.example.com", true],
		["https://**.example.com", "https://api.app.example.com", true],
		["api?.example.com", "api1.example.com", true],
		["api?.example.com", "api12.example.com", false],
		["/user/*", "/user/profile", true],
		["/user/*", "/user/profile/edit", false],
		["/user/*", "/user/profile/", true],
		["/user/*", "\\user\\profile", true],
		["/a/**/b", "/a/b", true],
		["/a/**/b", "/a/x/y/b", true],
		["/a/**/b", "/a/xb", false],
		["/a/\\*", "/a/*", true],
		["/a/\\*", "/a/b", false],
	] as const)("matches %s against %s (%s)", ([pattern, sample, expected]) => {
		expect(wildcardMatch(pattern)(sample)).toBe(expected);
	});

	/**
	 * CAPTCHA and rate-limit rules rely on a trailing `**` also matching the
	 * rest of the preceding segment.
	 */
	it.for([
		["/sign-in/**", "/sign-in", true],
		["/sign-in/**", "/sign-in/email", true],
		["/sign-in/**", "/sign-in/social/github", true],
		["/sign-in/**", "/sign-in-email", true],
		["/sign-in/**", "/sign-up/email", false],
	] as const)(
		"keeps trailing globstar adjacency for %s and %s (%s)",
		([pattern, sample, expected]) => {
			expect(wildcardMatch(pattern)(sample)).toBe(expected);
		},
	);

	/**
	 * A `**` before another segment may span no segments, so a CAPTCHA or
	 * rate-limit rule for `sign-in` under any prefix still covers `/sign-in`.
	 */
	it.for([
		["**/sign-in", "/sign-in", true],
		["**/sign-in", "sign-in", true],
		["**/sign-in", "/api/auth/sign-in", true],
		["**/sign-in", "/sign-in-email", false],
		["/a/**/b", "/a//b", true],
		["/a/**/b", "/a/x//b", true],
		["/a/**/b", "/a/x/yb", false],
	] as const)(
		"lets a non-final globstar span zero segments for %s and %s (%s)",
		([pattern, sample, expected]) => {
			expect(wildcardMatch(pattern)(sample)).toBe(expected);
		},
	);

	it("matches many wildcards against a long non-matching sample in linear time", () => {
		const pattern = `https://${"*.".repeat(24)}example.com`;
		const sample = `https://${"a.".repeat(20_000)}example.org`;

		expect(wildcardMatch(pattern)(sample)).toBe(false);
		expect(wildcardMatch(pattern)(sample.replace(/org$/, "com"))).toBe(true);
	});

	it("matches alternating wildcards and literals without backtracking", () => {
		const pattern = `${"*a".repeat(200)}b`;
		const sample = "a".repeat(20_000);

		expect(wildcardMatch(pattern)(sample)).toBe(false);
		expect(wildcardMatch(pattern)(`${sample}b`)).toBe(true);
	});
});
