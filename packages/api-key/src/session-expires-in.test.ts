import { getTestInstance } from "better-auth/test";
import { describe, expect, it } from "vitest";
import { apiKey } from ".";

describe("enableSessionForAPIKeys session expiry", () => {
	it("uses session.expiresIn as seconds for a key with no expiresAt", async () => {
		const expiresInSeconds = 60 * 60;
		const { auth, signInWithTestUser } = await getTestInstance({
			session: {
				expiresIn: expiresInSeconds,
			},
			plugins: [
				apiKey({
					enableSessionForAPIKeys: true,
				}),
			],
		});

		const { user } = await signInWithTestUser();
		const created = await auth.api.createApiKey({
			body: { userId: user.id },
		});
		expect(created.expiresAt).toBeNull();

		const headers = new Headers();
		headers.set("x-api-key", created.key);

		const before = Date.now();
		const session = await auth.api.getSession({ headers });
		expect(session?.session).toBeDefined();

		const ttlMs = new Date(session!.session.expiresAt).getTime() - before;
		// session.expiresIn is seconds. Treating it as milliseconds yields ~3.6s.
		expect(ttlMs).toBeGreaterThan(30 * 60 * 1000);
		expect(ttlMs).toBeLessThan(2 * expiresInSeconds * 1000);
	});
});
