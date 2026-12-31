import { getTestInstance } from "better-auth/test";
import { describe, expect, it, vi } from "vitest";
import { apiKey } from ".";

/**
 * @see https://github.com/better-auth/better-auth/issues/13046
 */
describe("verifyApiKey adapter failures", () => {
	it("should not treat adapter failures as invalid keys", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			logger: { disabled: true },
			plugins: [apiKey()],
		});
		const { headers } = await signInWithTestUser();
		const created = await auth.api.createApiKey({
			headers,
			body: {},
		});
		expect(created.key).toBeTruthy();

		const { adapter } = await auth.$context;
		const findOne = adapter.findOne.bind(adapter);
		vi.spyOn(adapter, "findOne").mockImplementation(async (input) => {
			if (input.model === "apikey") {
				throw new Error("STORE_UNAVAILABLE");
			}
			return findOne(input);
		});

		await expect(
			auth.api.verifyApiKey({
				body: { key: created.key! },
			}),
		).rejects.toThrow("STORE_UNAVAILABLE");
	});
});
