import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@better-fetch/fetch", () => ({
	betterFetch: vi.fn(),
}));

import { betterFetch } from "@better-fetch/fetch";
import { clientCredentialsToken } from "./client-credentials-token";

const mockedBetterFetch = vi.mocked(betterFetch);

describe("clientCredentialsToken", () => {
	beforeEach(() => {
		mockedBetterFetch.mockReset();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9076
	 */
	it.each([
		{ scope: "read write", expected: ["read", "write"] },
		{ scope: "read  write ", expected: ["read", "write"] },
		{ scope: ["read", "write"], expected: ["read", "write"] },
		{ scope: ["read", "", " write ", 1], expected: ["read", "write"] },
		{ scope: "", expected: [] },
		{ scope: null, expected: undefined },
		{ expected: undefined },
	])(
		"normalizes scope returned from client credentials responses ($scope)",
		async ({ expected, ...response }) => {
			mockedBetterFetch.mockResolvedValueOnce({
				data: {
					access_token: "new-access-token",
					token_type: "Bearer",
					...response,
				},
				error: null,
			});

			const tokens = await clientCredentialsToken({
				options: { clientId: "test-client", clientSecret: "test-secret" },
				tokenEndpoint: "https://example.com/token",
				scope: "read write admin",
			});

			expect(tokens.accessToken).toBe("new-access-token");
			expect(tokens.scopes).toEqual(expected);
		},
	);
});
