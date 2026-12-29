import { describe, expect, it } from "vitest";
import {
	authorizationQuerySchema,
	ResourceUriSchema,
	SafeUrlSchema,
	verificationValueSchema,
} from "./zod";

describe("SafeUrlSchema", () => {
	describe("HTTPS enforcement", () => {
		it("should accept HTTPS URLs", () => {
			const result = SafeUrlSchema.safeParse("https://example.com/callback");
			expect(result.success).toBe(true);
		});

		it("should accept HTTP localhost", () => {
			const result = SafeUrlSchema.safeParse(
				"http://localhost:3000/api/auth/callback",
			);
			expect(result.success).toBe(true);
		});

		it("should accept HTTP 127.0.0.1", () => {
			const result = SafeUrlSchema.safeParse("http://127.0.0.1:8080/callback");
			expect(result.success).toBe(true);
		});

		it("should accept HTTP [::1] (IPv6 localhost)", () => {
			const result = SafeUrlSchema.safeParse("http://[::1]:3000/callback");
			expect(result.success).toBe(true);
		});

		it("should reject HTTP for non-localhost domains", () => {
			const result = SafeUrlSchema.safeParse("http://example.com/callback");
			expect(result.success).toBe(false);
			expect(result.error?.issues[0]?.message).toContain("HTTPS");
		});

		it("should reject HTTP for IP addresses other than 127.0.0.1", () => {
			const result = SafeUrlSchema.safeParse("http://192.168.1.1/callback");
			expect(result.success).toBe(false);
		});

		it("should reject HTTP localhost.evil.com (subdomain attack)", () => {
			const result = SafeUrlSchema.safeParse(
				"http://localhost.evil.com/callback",
			);
			expect(result.success).toBe(false);
		});

		it("should reject HTTP 127.0.0.1.evil.com (subdomain attack)", () => {
			const result = SafeUrlSchema.safeParse(
				"http://127.0.0.1.evil.com/callback",
			);
			expect(result.success).toBe(false);
		});
	});

	describe("dangerous schemes", () => {
		it("should reject javascript: scheme", () => {
			const result = SafeUrlSchema.safeParse("javascript:alert(1)");
			expect(result.success).toBe(false);
			expect(result.error?.issues[0]?.message).toContain("javascript:");
		});

		it("should reject data: scheme", () => {
			const result = SafeUrlSchema.safeParse("data:text/html,<script>");
			expect(result.success).toBe(false);
			expect(result.error?.issues[0]?.message).toContain("data:");
		});

		it("should reject vbscript: scheme", () => {
			const result = SafeUrlSchema.safeParse("vbscript:msgbox");
			expect(result.success).toBe(false);
			expect(result.error?.issues[0]?.message).toContain("vbscript:");
		});
	});

	describe("custom schemes (mobile apps)", () => {
		it("should accept custom schemes for mobile apps", () => {
			const result = SafeUrlSchema.safeParse("myapp://oauth/callback");
			expect(result.success).toBe(true);
		});
	});

	describe("URL parsing", () => {
		it("should reject URLs with fragments", () => {
			const result = SafeUrlSchema.safeParse("https://api.example.com#frag");
			expect(result.success).toBe(false);
		});

		it("should reject URLs with a bare trailing fragment marker", () => {
			const result = SafeUrlSchema.safeParse("https://api.example.com/cb#");
			expect(result.success).toBe(false);
		});

		it("should reject invalid URLs", () => {
			const result = SafeUrlSchema.safeParse("not-a-valid-url");
			expect(result.success).toBe(false);
		});

		it("should reject empty strings", () => {
			const result = SafeUrlSchema.safeParse("");
			expect(result.success).toBe(false);
		});
	});
});

describe("ResourceUriSchema (RFC 8707 resource indicator)", () => {
	it("accepts an HTTPS absolute URI", () => {
		expect(ResourceUriSchema.safeParse("https://api.example.com").success).toBe(
			true,
		);
	});

	it("accepts a non-loopback HTTP absolute URI (not HTTPS-restricted)", () => {
		expect(ResourceUriSchema.safeParse("http://internal.svc/api").success).toBe(
			true,
		);
	});

	it("accepts a urn resource identifier", () => {
		expect(ResourceUriSchema.safeParse("urn:example:api").success).toBe(true);
	});

	it("rejects a fragment, including a bare trailing marker", () => {
		expect(
			ResourceUriSchema.safeParse("https://api.example.com#x").success,
		).toBe(false);
		expect(
			ResourceUriSchema.safeParse("https://api.example.com#").success,
		).toBe(false);
	});

	it("rejects a relative (non-absolute) URI", () => {
		expect(ResourceUriSchema.safeParse("/api").success).toBe(false);
	});

	it("rejects dangerous schemes", () => {
		expect(ResourceUriSchema.safeParse("javascript:alert(1)").success).toBe(
			false,
		);
	});
});

describe("response_mode validation", () => {
	it("rejects unsupported values in new authorization requests", () => {
		const result = authorizationQuerySchema.safeParse({
			client_id: "client",
			response_mode: "form_post",
		});
		expect(result.success).toBe(false);
	});

	it("accepts legacy values in stored authorization codes", () => {
		const result = verificationValueSchema.safeParse({
			type: "authorization_code",
			query: {
				client_id: "client",
				response_mode: "form_post",
			},
			sessionId: "session",
			userId: "user",
		});
		expect(result.success).toBe(true);
	});
});
