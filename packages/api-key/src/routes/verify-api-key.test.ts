import { getTestInstance } from "better-auth/test";
import { describe, expect, it, vi } from "vitest";
import { apiKey } from "..";

describe("verifyApiKey database error propagation", () => {
	/**
	 * @see https://github.com/better-auth/better-auth/issues/13046
	 */
	it("propagates unexpected database errors as INTERNAL_SERVER_ERROR instead of INVALID_API_KEY", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			logger: { disabled: true },
			plugins: [apiKey()],
		});
		const { user } = await signInWithTestUser();
		const created = await auth.api.createApiKey({
			body: { userId: user.id },
		});

		const { adapter } = await auth.$context;
		const findOne = adapter.findOne.bind(adapter);
		const cause = new Error("D1 overloaded");
		const spy = vi
			.spyOn(adapter, "findOne")
			.mockImplementation(async (input) => {
				if (input.model === "apikey") throw cause;
				return findOne(input);
			});

		await expect(
			auth.api.verifyApiKey({ body: { key: created.key } }),
		).rejects.toMatchObject({
			status: "INTERNAL_SERVER_ERROR",
			body: {
				code: "INTERNAL_SERVER_ERROR",
				message: "Internal server error",
			},
			cause,
		});

		spy.mockRestore();

		// Genuine invalid credentials still return { valid: false, error: { code: "INVALID_API_KEY" } }
		const invalid = await auth.api.verifyApiKey({
			body: { key: "invalid-key" },
		});
		expect(invalid.valid).toBe(false);
		expect(invalid.error?.code).toBe("INVALID_API_KEY");
		expect(invalid.key).toBeNull();
	});
});
