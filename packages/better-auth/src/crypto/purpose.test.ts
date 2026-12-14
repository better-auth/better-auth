import type { SecretConfig } from "@better-auth/core";
import { describe, expect, it } from "vitest";
import { symmetricDecrypt, symmetricEncrypt } from "./index";
import { deriveEncryptionKey } from "./purpose";

const purposes = [
	"oauth-state-cookie",
	"oauth-proxy-state",
	"oauth-proxy-package",
	"oauth-proxy-profile",
];

/**
 * @see https://github.com/better-auth/better-auth/security/advisories/GHSA-r4xp-prcw-77qf
 */
describe("OAuth encryption purposes", () => {
	it.each(purposes)("decrypts %s only for its own purpose", async (purpose) => {
		const secret = "shared-secret-at-least-32-characters";
		const ciphertext = await symmetricEncrypt({
			key: deriveEncryptionKey(secret, purpose),
			data: "synthetic payload",
		});
		expect(
			await symmetricDecrypt({
				key: deriveEncryptionKey(secret, purpose),
				data: ciphertext,
			}),
		).toBe("synthetic payload");
		for (const otherPurpose of purposes.filter((other) => other !== purpose)) {
			await expect(
				symmetricDecrypt({
					key: deriveEncryptionKey(secret, otherPurpose),
					data: ciphertext,
				}),
			).rejects.toThrow();
		}
		await expect(
			symmetricDecrypt({ key: secret, data: ciphertext }),
		).rejects.toThrow();
	});

	it.each(purposes)(
		"decrypts bare %s ciphertext with its purpose-derived legacy key",
		async (purpose) => {
			const oldSecret = "old-secret-at-least-32-characters!!";
			const rotatedConfig: SecretConfig = {
				keys: new Map([[2, "new-secret-at-least-32-characters!!"]]),
				currentVersion: 2,
				legacySecret: oldSecret,
			};
			const ciphertext = await symmetricEncrypt({
				key: deriveEncryptionKey(oldSecret, purpose),
				data: "in-flight derived profile",
			});
			expect(ciphertext).not.toMatch(/^\$ba\$/);
			expect(
				await symmetricDecrypt({
					key: deriveEncryptionKey(rotatedConfig, purpose),
					data: ciphertext,
				}),
			).toBe("in-flight derived profile");
			await expect(
				symmetricDecrypt({
					key: deriveEncryptionKey(
						rotatedConfig,
						purpose === "oauth-proxy-package"
							? "oauth-state-cookie"
							: "oauth-proxy-package",
					),
					data: ciphertext,
				}),
			).rejects.toThrow();
		},
	);

	it.each(purposes)(
		"preserves %s rotation without accepting the shared key",
		async (purpose) => {
			const oldSecret = "old-secret-at-least-32-characters!!";
			const newSecret = "new-secret-at-least-32-characters!!";
			const oldConfig: SecretConfig = {
				keys: new Map([[1, oldSecret]]),
				currentVersion: 1,
			};
			const rotatedConfig: SecretConfig = {
				keys: new Map([
					[2, newSecret],
					[1, oldSecret],
				]),
				currentVersion: 2,
				legacySecret: oldSecret,
			};
			const oldCiphertext = await symmetricEncrypt({
				key: deriveEncryptionKey(oldConfig, purpose),
				data: "old profile",
			});
			expect(oldCiphertext).toMatch(/^\$ba\$1\$/);
			expect(
				await symmetricDecrypt({
					key: deriveEncryptionKey(rotatedConfig, purpose),
					data: oldCiphertext,
				}),
			).toBe("old profile");
			await expect(
				symmetricDecrypt({
					key: deriveEncryptionKey(
						rotatedConfig,
						purpose === "oauth-proxy-package"
							? "oauth-state-cookie"
							: "oauth-proxy-package",
					),
					data: oldCiphertext,
				}),
			).rejects.toThrow();
			const legacyCiphertext = await symmetricEncrypt({
				key: oldSecret,
				data: "pre-upgrade profile",
			});
			await expect(
				symmetricDecrypt({
					key: deriveEncryptionKey(rotatedConfig, purpose),
					data: legacyCiphertext,
				}),
			).rejects.toThrow();
		},
	);
});

describe("deriveEncryptionKey", () => {
	it("derives the HKDF-SHA256 key that existing ciphertexts depend on", async () => {
		const { hkdfSync } = await import("node:crypto");
		const { deriveEncryptionKey: exported } = await import("./index");
		const secret = "shared-secret-at-least-32-characters";
		const purpose = "my-plugin:stored-value";
		const expected = Buffer.from(
			hkdfSync(
				"sha256",
				secret,
				"better-auth:oauth-encryption:v1",
				`better-auth:${purpose}:v1`,
				32,
			),
		).toString("hex");

		expect(exported(secret, purpose)).toBe(expected);
		expect(
			exported(
				{
					keys: new Map([[3, secret]]),
					currentVersion: 3,
					legacySecret: secret,
				},
				purpose,
			),
		).toEqual({
			keys: new Map([[3, expected]]),
			currentVersion: 3,
			legacySecret: expected,
		});
	});
});
