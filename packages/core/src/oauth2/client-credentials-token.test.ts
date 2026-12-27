import { betterFetch } from "@better-fetch/fetch";
import { describe, expect, it, vi } from "vitest";
import { clientCredentialsToken } from "./client-credentials-token";

vi.mock("@better-fetch/fetch", () => ({
	betterFetch: vi.fn(),
}));

const mockedBetterFetch = vi.mocked(betterFetch);

const request = {
	options: { clientId: "test-client", clientSecret: "test-secret" },
	tokenEndpoint: "https://example.com/token",
	scope: "read write",
};

describe("clientCredentialsToken", () => {
	/**
	 * @see https://github.com/better-auth/better-auth/issues/9076
	 */
	it("accepts a scope array", async () => {
		mockedBetterFetch.mockResolvedValueOnce({
			data: { access_token: "access-token", scope: ["read", "write"] },
			error: null,
		});

		const tokens = await clientCredentialsToken(request);

		expect(tokens.accessToken).toBe("access-token");
		expect(tokens.scopes).toEqual(["read", "write"]);
	});

	/**
	 * @see https://datatracker.ietf.org/doc/html/rfc6749#section-5.1
	 */
	it("leaves scopes undefined when the response omits scope", async () => {
		mockedBetterFetch.mockResolvedValueOnce({
			data: { access_token: "access-token" },
			error: null,
		});

		const tokens = await clientCredentialsToken(request);

		expect(tokens.accessToken).toBe("access-token");
		expect(tokens.scopes).toBeUndefined();
	});

	/**
	 * @see https://datatracker.ietf.org/doc/html/rfc6749#section-5.1
	 */
	it("records an expires_in value of 0", async () => {
		mockedBetterFetch.mockResolvedValueOnce({
			data: { access_token: "access-token", expires_in: 0 },
			error: null,
		});

		const before = Date.now();
		const tokens = await clientCredentialsToken(request);

		expect(tokens.accessTokenExpiresAt).toBeInstanceOf(Date);
		expect(tokens.accessTokenExpiresAt!.getTime()).toBeGreaterThanOrEqual(
			before,
		);
		expect(tokens.accessTokenExpiresAt!.getTime()).toBeLessThanOrEqual(
			Date.now(),
		);
	});
});
