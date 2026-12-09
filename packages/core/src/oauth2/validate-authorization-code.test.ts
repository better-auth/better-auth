import http from "node:http";
import { describe, expect, it } from "vitest";
import {
	authorizationCodeRequest,
	validateAuthorizationCode,
} from "./validate-authorization-code";

describe("authorizationCodeRequest", () => {
	it("sends caller headers and keeps client authentication on top", async () => {
		const { headers } = await authorizationCodeRequest({
			code: "auth-code",
			redirectURI: "https://rp.example.com/callback",
			options: { clientId: "test-client", clientSecret: "test-secret" },
			authentication: "basic",
			headers: { "X-Custom-Header": "test-value", Authorization: "spoofed" },
		});

		expect(headers["x-custom-header"]).toBe("test-value");
		expect(headers.authorization).toMatch(/^Basic /);
		expect(new Headers(headers).get("authorization")).toBe(
			headers.authorization,
		);
	});

	it("lets a custom auth hook replace a caller header in any casing", async () => {
		const { headers } = await authorizationCodeRequest({
			code: "auth-code",
			redirectURI: "https://rp.example.com/callback",
			options: { clientId: "test-client" },
			headers: { Authorization: "Bearer caller" },
			tokenEndpointAuth: {
				method: "custom",
				customizeRequest: ({ headers }) => {
					expect(headers.hasOwnProperty("Authorization")).toBe(true);
					expect(headers.Authorization).toBe("Bearer caller");
					headers.Authorization = "first";
					headers.authorization = "Custom hook";
				},
			},
		});

		expect(new Headers(headers).get("authorization")).toBe("Custom hook");
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/13086
 */
describe("validateAuthorizationCode timeout", () => {
	it("aborts when the token endpoint stalls beyond ProviderOptions.timeout", async () => {
		const server = http.createServer((_req, _res) => {
			// Accept connection and intentionally never reply.
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", () => resolve()),
		);
		const address = server.address();
		if (!address || typeof address === "string") {
			throw new Error("Expected numeric server port");
		}

		try {
			await expect(
				Promise.race([
					validateAuthorizationCode({
						code: "auth-code",
						redirectURI: "http://localhost:3000/api/auth/callback/test",
						options: {
							clientId: "test-client",
							clientSecret: "test-secret",
							timeout: 50,
						},
						tokenEndpoint: `http://127.0.0.1:${address.port}/token`,
					}),
					new Promise((_, reject) =>
						setTimeout(
							() => reject(new Error("validateAuthorizationCode hung")),
							1_000,
						),
					),
				]),
			).rejects.toThrow(/timed out/i);
		} finally {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	it("aborts when the token endpoint sends headers and stalls the response body", async () => {
		const server = http.createServer((_req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.flushHeaders();
			// Intentionally never end the response body.
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", () => resolve()),
		);
		const address = server.address();
		if (!address || typeof address === "string") {
			throw new Error("Expected numeric server port");
		}

		try {
			await expect(
				Promise.race([
					validateAuthorizationCode({
						code: "auth-code",
						redirectURI: "http://localhost:3000/api/auth/callback/test",
						options: {
							clientId: "test-client",
							clientSecret: "test-secret",
							timeout: 50,
						},
						tokenEndpoint: `http://127.0.0.1:${address.port}/token`,
					}),
					new Promise((_, reject) =>
						setTimeout(
							() => reject(new Error("validateAuthorizationCode hung")),
							1_000,
						),
					),
				]),
			).rejects.toThrow(/timed out/i);
		} finally {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});
});
