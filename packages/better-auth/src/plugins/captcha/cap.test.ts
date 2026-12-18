import {
	afterEach,
	beforeEach,
	describe,
	expect,
	expectTypeOf,
	it,
	vi,
} from "vitest";
import { getTestInstance } from "../../test-utils/test-instance";
import type { CaptchaOptions } from ".";
import { captcha } from ".";
import { CAPTCHA_VERIFY_TIMEOUT_MS } from "./constants";

/**
 * @see https://github.com/better-auth/better-auth/issues/13486
 * @see https://trycap.dev/guide/#verification-errors
 */
describe("cap", async () => {
	const options = {
		provider: "cap",
		secretKey: "test-secret",
		siteVerifyURLOverride: "http://cap.internal:3000/site/siteverify",
	} as const;
	const token = "site:test:token";
	const headers = { "x-captcha-response": token };
	const log = vi.fn();
	const { auth, client, testUser } = await getTestInstance({
		plugins: [captcha(options)],
		logger: { log },
	});
	const signIn = () => client.signIn.email(testUser, { headers });

	// Keep betterFetch's parsing of non-2xx responses in the test.
	const verify = vi.fn<typeof fetch>();
	beforeEach(() => {
		verify.mockReset();
		log.mockClear();
		vi.stubGlobal("fetch", verify);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("requires the verification URL and secret for Cap", () => {
		expectTypeOf<Extract<CaptchaOptions, { provider: "cap" }>>().toMatchTypeOf<{
			siteVerifyURLOverride: string;
			secretKey: string;
		}>();
	});

	it("signs in after sending only the secret and token to the configured site", async () => {
		verify.mockResolvedValueOnce(
			Response.json({ success: true, riskFlags: [] }),
		);
		const result = await client.signIn.email(testUser, {
			headers: { ...headers, "x-forwarded-for": "192.0.2.1" },
		});

		expect(result.data?.user.email).toBe(testUser.email);
		expect(verify).toHaveBeenCalledOnce();
		const request = new Request(...verify.mock.calls[0]!);
		expect(request.url).toBe(options.siteVerifyURLOverride);
		expect(request.method).toBe("POST");
		// Cloudflare Workers does not support `redirect: "error"`.
		expect(request.redirect).toBe("manual");
		expect(request.headers.get("content-type")).toBe("application/json");
		expect(await request.json()).toEqual({
			secret: options.secretKey,
			response: token,
		});
	});

	it("sends an already encoded verification URL unchanged", async () => {
		const siteVerifyURL = "https://cap.example.com/a%20b/site/siteverify";
		const { client } = await getTestInstance({
			plugins: [captcha({ ...options, siteVerifyURLOverride: siteVerifyURL })],
		});
		verify.mockResolvedValueOnce(Response.json({ success: true }));
		const result = await client.signIn.email(testUser, { headers });

		expect(result.data?.user.email).toBe(testUser.email);
		expect(new Request(...verify.mock.calls[0]!).url).toBe(siteVerifyURL);
	});

	it.each([301, 302, 303, 307, 308])(
		"does not follow an HTTP %i redirect",
		async (status) => {
			verify.mockResolvedValueOnce(
				Response.json(
					{ success: true },
					{ status, headers: { location: "https://attacker.example/" } },
				),
			);
			const result = await signIn();
			expect(result.error).toMatchObject({
				status: 500,
				code: "UNKNOWN_ERROR",
			});
			expect(result.data).toBeNull();
			expect(verify).toHaveBeenCalledOnce();
		},
	);

	it.each([
		["siteVerifyURLOverride", undefined],
		["siteVerifyURLOverride", ""],
		["siteVerifyURLOverride", "/site/siteverify"],
		["siteVerifyURLOverride", "https://"],
		["siteVerifyURLOverride", "https:siteverify"],
		["siteVerifyURLOverride", "file:///siteverify"],
		["siteVerifyURLOverride", "https://user:pass@cap.example.com/siteverify"],
		["siteVerifyURLOverride", "https://cap.example.com/site/siteverify#"],
		["secretKey", undefined],
		["secretKey", ""],
		["secretKey", " "],
	] as const)(
		"fails before verification with %s set to %s",
		async (key, value) => {
			const { client } = await getTestInstance({
				plugins: [captcha({ ...options, [key]: value })],
			});
			const result = await client.signIn.email(testUser, { headers });

			expect(result.error).toMatchObject({
				status: 500,
				code: "UNKNOWN_ERROR",
			});
			expect(verify).not.toHaveBeenCalled();
		},
	);

	it.each([
		["/sign-in/email", {}],
		["/sign-up/email", { "x-captcha-response": "" }],
		["/request-password-reset", {}],
	] as const)(
		"requires a token on %s without contacting Cap",
		async (path, headers) => {
			const response = await auth.handler(
				new Request(`http://localhost:3000/api/auth${path}`, {
					method: "POST",
					headers,
				}),
			);
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({ code: "MISSING_RESPONSE" });
			expect(verify).not.toHaveBeenCalled();
		},
	);

	it("respects custom paths and prevents account creation on rejection", async () => {
		const { client, auth } = await getTestInstance({
			plugins: [captcha({ ...options, endpoints: ["/sign-up/*"] })],
		});
		const signInResult = await client.signIn.email(testUser);
		expect(signInResult.data?.user.email).toBe(testUser.email);
		expect(verify).not.toHaveBeenCalled();

		verify.mockResolvedValueOnce(Response.json({ success: false }));
		const email = "blocked@example.com";
		const result = await client.signUp.email(
			{ email, name: testUser.name, password: testUser.password },
			{ headers },
		);
		expect(result.error).toMatchObject({
			status: 403,
			code: "VERIFICATION_FAILED",
		});
		expect(verify).toHaveBeenCalledOnce();
		const { internalAdapter } = await auth.$context;
		expect(await internalAdapter.findUserByEmail(email)).toBeNull();
	});

	it.each([
		[400, "Missing required parameters"],
		[403, "Token expired"],
		[404, "Token not found"],
	] as const)("rejects a token on HTTP %i with %s", async (status, error) => {
		verify.mockResolvedValueOnce(
			Response.json({ success: false, error }, { status }),
		);
		const result = await signIn();
		expect(result.error).toMatchObject({
			status: 403,
			code: "VERIFICATION_FAILED",
		});
		expect(result.data).toBeNull();
		expect(verify).toHaveBeenCalledOnce();
	});

	it("rejects a token issued for another site key", async () => {
		verify.mockResolvedValueOnce(
			Response.json(
				{ success: false, error: "Invalid site key or secret" },
				{ status: 404 },
			),
		);
		const result = await client.signIn.email(testUser, {
			headers: { "x-captcha-response": "other:test:token" },
		});
		expect(result.error).toMatchObject({
			status: 403,
			code: "VERIFICATION_FAILED",
		});
		expect(verify).toHaveBeenCalledOnce();
		expect(log).not.toHaveBeenCalledWith(
			"error",
			expect.anything(),
			expect.anything(),
		);
		// A wrong site key in the URL makes every token look foreign.
		expect(log).toHaveBeenCalledWith("warn", "Cap verification failed", {
			provider: "cap",
			reason: "foreign_site_key",
			expectedSiteKey: "site",
		});
	});

	it("treats a site key mismatch as a configuration error without a site key in the URL", async () => {
		const { client } = await getTestInstance({
			plugins: [
				captcha({
					...options,
					siteVerifyURLOverride: "http://cap.internal:3000/siteverify",
				}),
			],
		});
		verify.mockResolvedValueOnce(
			Response.json(
				{ success: false, error: "Invalid site key or secret" },
				{ status: 404 },
			),
		);
		const result = await client.signIn.email(testUser, {
			headers: { "x-captcha-response": "other:test:token" },
		});
		expect(result.error).toMatchObject({ status: 500, code: "UNKNOWN_ERROR" });
		expect(verify).toHaveBeenCalledOnce();
	});

	it.each([
		[403, { success: false, error: "Invalid site key or secret" }],
		[404, { success: false, error: "Invalid site key or secret" }],
		[403, { success: false }],
		[404, { error: "Token not found" }],
		[429, { error: "Rate limit exceeded" }],
		[503, { success: false, error: "Token expired" }],
		[502, { success: true }],
		[202, { success: true }],
		[200, {}],
		[200, null],
		[200, { success: "true" }],
		[200, { success: 1 }],
	] as const)("fails closed on HTTP %i with %j", async (status, body) => {
		verify.mockResolvedValueOnce(Response.json(body, { status }));
		const result = await signIn();
		expect(result.error).toMatchObject({ status: 500, code: "UNKNOWN_ERROR" });
		expect(result.data).toBeNull();
		expect(verify).toHaveBeenCalledOnce();
	});

	it.each([
		["application/json", '{"success":true'],
		["text/html", '{"success":true}'],
	] as const)(
		"fails closed on malformed or unexpected %s responses",
		async (type, body) => {
			verify.mockResolvedValueOnce(
				new Response(body, {
					headers: { "content-type": type },
				}),
			);
			const result = await signIn();
			expect(result.error).toMatchObject({
				status: 500,
				code: "UNKNOWN_ERROR",
			});
		},
	);

	it("does not retry or expose sensitive network errors", async () => {
		verify.mockRejectedValueOnce(new Error(`${options.secretKey} ${token}`));
		const result = await signIn();
		expect(result.error).toMatchObject({
			status: 500,
			code: "UNKNOWN_ERROR",
			message: "Something went wrong",
		});
		expect(verify).toHaveBeenCalledOnce();
		expect(log).toHaveBeenCalledWith(
			"error",
			"CAPTCHA service unavailable",
			expect.anything(),
		);
		const details = JSON.stringify([result.error, log.mock.calls]);
		expect(details).not.toContain(options.secretKey);
		expect(details).not.toContain(token);
	});

	it("bounds verification with the shared timeout and fails closed on abort", async () => {
		const controller = new AbortController();
		const timeout = vi
			.spyOn(AbortSignal, "timeout")
			.mockReturnValue(controller.signal);
		verify.mockImplementationOnce(async (_, init) => {
			controller.abort();
			init?.signal?.throwIfAborted();
			return Response.json({ success: true });
		});
		const result = await signIn();
		expect(timeout).toHaveBeenCalledWith(CAPTCHA_VERIFY_TIMEOUT_MS);
		expect(verify).toHaveBeenCalledOnce();
		expect(result.error).toMatchObject({ status: 500, code: "UNKNOWN_ERROR" });
	});

	it("keeps the timeout active while the response body is read", async () => {
		const controller = new AbortController();
		vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
		verify.mockImplementationOnce(async (_, init) => {
			// Headers arrive, then the body stalls until the request is aborted.
			const body = new ReadableStream({
				start(stream) {
					stream.enqueue(new TextEncoder().encode('{"success":'));
					init?.signal?.addEventListener("abort", () =>
						stream.error(init.signal?.reason),
					);
				},
			});
			setTimeout(() => controller.abort(), 0);
			return new Response(body, {
				headers: { "content-type": "application/json" },
			});
		});
		const result = await signIn();
		expect(verify).toHaveBeenCalledOnce();
		expect(result.error).toMatchObject({ status: 500, code: "UNKNOWN_ERROR" });
	});
});
