import { describe, expect, it, vi } from "vitest";
import { readOIDCConfig } from "./client-secret";

type SecretContext = Parameters<typeof readOIDCConfig>[0];

describe("readOIDCConfig", () => {
	it("escapes the provider ID in the unreadable-secret log line", async () => {
		const error = vi.fn();
		const context = { logger: { error } } as unknown as SecretContext;

		await expect(
			readOIDCConfig(
				context,
				undefined,
				{ clientId: "client", clientSecret: { v: 2 } } as never,
				{ decryptSecret: true, providerId: 'evil\n[ERROR] forged "entry"' },
			),
		).rejects.toThrow("could not be read");

		const [message] = error.mock.calls[0] ?? [];
		expect(message).not.toContain("\n");
		expect(message).toContain(JSON.stringify('evil\n[ERROR] forged "entry"'));
	});
});
