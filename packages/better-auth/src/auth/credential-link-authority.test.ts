import { afterEach, describe, expect, it, vi } from "vitest";
import { magicLink } from "../plugins/magic-link";
import { getTestInstance } from "../test-utils";

afterEach(() => vi.unstubAllEnvs());

describe("credential link authority", () => {
	it.each([
		{ origin: "https://app.example", nodeEnv: "production", allowed: false },
		{ origin: "https://app.example", nodeEnv: "development", allowed: true },
		{ origin: "http://localhost:3000", nodeEnv: "production", allowed: true },
		{ origin: "http://127.0.0.1:3000", nodeEnv: "production", allowed: true },
		{
			origin: "https://app.example",
			baseURL: "https://app.example",
			nodeEnv: "production",
			allowed: true,
		},
		{
			origin: "https://app.example",
			baseURL: { allowedHosts: ["app.example"] },
			nodeEnv: "production",
			allowed: true,
		},
	])(
		"uses a permitted link origin ($origin, baseURL=$baseURL, $nodeEnv)",
		async ({ origin, baseURL, allowed, nodeEnv }) => {
			const sendResetPassword = vi.fn();
			const sendVerificationEmail = vi.fn();
			const sendMagicLink = vi.fn();
			const { auth, testUser } = await getTestInstance({
				baseURL,
				emailAndPassword: { enabled: true, sendResetPassword },
				emailVerification: { sendVerificationEmail },
				plugins: [magicLink({ sendMagicLink })],
			});
			vi.stubEnv("NODE_ENV", nodeEnv);

			for (const [path, send] of [
				["request-password-reset", sendResetPassword],
				["send-verification-email", sendVerificationEmail],
				["sign-in/magic-link", sendMagicLink],
			] as const) {
				const response = await auth.handler(
					new Request(`${origin}/api/auth/${path}`, {
						method: "POST",
						headers: { "content-type": "application/json", origin },
						body: JSON.stringify({ email: testUser.email }),
					}),
				);
				expect(response.status, path).toBe(allowed ? 200 : 500);
				if (allowed) {
					expect(send).toHaveBeenCalledOnce();
					expect(new URL(send.mock.calls[0]![0].url).origin).toBe(origin);
				} else {
					expect(await response.json()).toMatchObject({
						message:
							"Configure baseURL or allowedHosts to send credential links in production.",
					});
					expect(send).not.toHaveBeenCalled();
				}
			}
		},
	);
});
