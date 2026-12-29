import { expect, it, vi } from "vitest";
import { github } from "./github";

/**
 * @see https://www.rfc-editor.org/rfc/rfc9110#section-10.1.5
 */
it("sends the GitHub user agent when exchanging and refreshing tokens", async () => {
	const requests: Request[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		requests.push(new Request(input, init));
		return Response.json({
			access_token: "token",
			token_type: "bearer",
			scope: "",
		});
	});

	const provider = github({ clientId: "client", clientSecret: "secret" });
	await provider.validateAuthorizationCode({
		code: "code",
		codeVerifier: "verifier",
		redirectURI: "https://example.com/callback",
	});
	await provider.refreshAccessToken("refresh-token");

	expect(requests).toHaveLength(2);
	for (const request of requests) {
		expect(request.url).toBe("https://github.com/login/oauth/access_token");
		expect(request.headers.get("user-agent")).toBe("better-auth");
	}
});
