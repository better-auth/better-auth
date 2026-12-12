import { describe, expect, it } from "vitest";
import {
	buildSignedOAuthQuery,
	canonicalizeOAuthQueryParams,
	setSignedOAuthQueryParameterNames,
	toBase64Url,
} from "./signed-query";

const signedQueryParameterNameParam = "ba_param";

describe("signed OAuth query", () => {
	it("builds oauth_query from declared signed params", () => {
		const signedParams = new URLSearchParams();
		signedParams.set("client_id", "client-a");
		signedParams.set("custom_authorization_context", "tenant-a");
		signedParams.append("resource", "https://api.example.com");
		signedParams.set("exp", "123");
		setSignedOAuthQueryParameterNames(signedParams);
		signedParams.set("sig", "test-sig");

		const reorderedParams = new URLSearchParams();
		for (const [key, value] of [...signedParams.entries()].reverse()) {
			reorderedParams.append(key, value);
		}
		reorderedParams.append("utm_email", "user@example.com");

		const oauthQuery = buildSignedOAuthQuery(`?${reorderedParams.toString()}`);
		if (!oauthQuery) {
			throw new Error("Expected signed OAuth query");
		}
		const oauthParams = new URLSearchParams(oauthQuery);

		expect(oauthParams.get("custom_authorization_context")).toBe("tenant-a");
		expect(oauthParams.get("resource")).toBe("https://api.example.com");
		expect(oauthParams.get("utm_email")).toBeNull();
		expect(oauthParams.getAll(signedQueryParameterNameParam)).toContain(
			"custom_authorization_context",
		);
	});

	it("ignores legacy signed queries without declared signed params", () => {
		expect(buildSignedOAuthQuery("?client_id=client-a&sig=test-sig")).toBe(
			undefined,
		);
	});

	it("canonicalizes repeated params by key and value", () => {
		const params = new URLSearchParams();
		params.append("resource", "https://b.example.com");
		params.append("client_id", "client-a");
		params.append("resource", "https://a.example.com");

		expect(canonicalizeOAuthQueryParams(params).toString()).toBe(
			"client_id=client-a&resource=https%3A%2F%2Fa.example.com&resource=https%3A%2F%2Fb.example.com",
		);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/13265
	 */
	describe("router-folded repeated keys", () => {
		it("unfolds a JSON-array ba_param back into repeated keys", () => {
			const signedParams = new URLSearchParams();
			signedParams.set("client_id", "client-a");
			signedParams.set("custom_authorization_context", "tenant-a");
			signedParams.append("resource", "https://api.example.com");
			signedParams.set("exp", "123");
			setSignedOAuthQueryParameterNames(signedParams);
			signedParams.set("sig", "test-sig");

			const folded = new URLSearchParams(signedParams);
			const paramNames = signedParams.getAll(signedQueryParameterNameParam);
			folded.delete(signedQueryParameterNameParam);
			folded.set(signedQueryParameterNameParam, JSON.stringify(paramNames));
			folded.set("tab", "org");

			const oauthQuery = buildSignedOAuthQuery(`?${folded.toString()}`);
			if (!oauthQuery) {
				throw new Error("Expected signed OAuth query");
			}
			const oauthParams = new URLSearchParams(oauthQuery);

			expect(oauthParams.get("client_id")).toBe("client-a");
			expect(oauthParams.get("custom_authorization_context")).toBe("tenant-a");
			expect(oauthParams.get("resource")).toBe("https://api.example.com");
			expect(oauthParams.get("tab")).toBeNull();
			expect(oauthParams.getAll(signedQueryParameterNameParam)).toEqual(
				paramNames,
			);
		});

		it("unfolds JSON-array repeated resource values alongside folded ba_param", () => {
			const signedParams = new URLSearchParams();
			signedParams.set("client_id", "client-a");
			signedParams.append("resource", "https://b.example.com");
			signedParams.append("resource", "https://a.example.com");
			signedParams.set("exp", "123");
			setSignedOAuthQueryParameterNames(signedParams);
			signedParams.set("sig", "test-sig");

			const folded = new URLSearchParams(signedParams);
			folded.delete(signedQueryParameterNameParam);
			folded.set(
				signedQueryParameterNameParam,
				JSON.stringify(signedParams.getAll(signedQueryParameterNameParam)),
			);
			folded.delete("resource");
			folded.set("resource", JSON.stringify(signedParams.getAll("resource")));

			const oauthQuery = buildSignedOAuthQuery(`?${folded.toString()}`);
			if (!oauthQuery) {
				throw new Error("Expected signed OAuth query");
			}
			const oauthParams = new URLSearchParams(oauthQuery);
			expect(oauthParams.getAll("resource")).toEqual([
				"https://b.example.com",
				"https://a.example.com",
			]);
		});

		it("canonicalizes folded ba_param and resource identically to repeated keys", () => {
			const params = new URLSearchParams();
			params.set("client_id", "client-a");
			params.append("resource", "https://b.example.com");
			params.append("resource", "https://a.example.com");
			params.set("exp", "123");
			setSignedOAuthQueryParameterNames(params);

			const folded = new URLSearchParams(params);
			folded.delete(signedQueryParameterNameParam);
			folded.set(
				signedQueryParameterNameParam,
				JSON.stringify(params.getAll(signedQueryParameterNameParam)),
			);
			folded.delete("resource");
			folded.set("resource", JSON.stringify(params.getAll("resource")));

			expect(canonicalizeOAuthQueryParams(folded).toString()).toBe(
				canonicalizeOAuthQueryParams(params).toString(),
			);
		});

		it("does not unfold empty, non-string, malformed, or already-repeated ba_param values", () => {
			for (const bad of ["[]", '["client_id",123]', '[""]', "[invalid"]) {
				const params = new URLSearchParams();
				params.set("client_id", "client-a");
				params.set(signedQueryParameterNameParam, bad);
				expect(
					canonicalizeOAuthQueryParams(params).getAll(
						signedQueryParameterNameParam,
					),
				).toEqual([bad]);
			}

			const mixed = new URLSearchParams();
			mixed.append(signedQueryParameterNameParam, '["client_id","exp"]');
			mixed.append(signedQueryParameterNameParam, "extra");
			expect(
				canonicalizeOAuthQueryParams(mixed).getAll(
					signedQueryParameterNameParam,
				),
			).toEqual(['["client_id","exp"]', "extra"]);
		});
	});
});

describe("toBase64Url", () => {
	it("rewrites the standard alphabet and drops trailing padding", () => {
		expect(toBase64Url("a+b/c==")).toBe("a-b_c");
		expect(toBase64Url("abc")).toBe("abc");
		expect(toBase64Url("==")).toBe("");
	});

	it("keeps padding that is not trailing", () => {
		expect(toBase64Url("a=b=")).toBe("a=b");
	});

	it("handles a long run of padding in linear time", () => {
		const input = `${"=".repeat(100_000)}x`;
		const started = performance.now();
		expect(toBase64Url(input)).toBe(input);
		expect(performance.now() - started).toBeLessThan(1_000);
	});
});
