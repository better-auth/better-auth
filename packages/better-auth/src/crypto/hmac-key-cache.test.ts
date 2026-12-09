import { createHMAC } from "@better-auth/utils/hmac";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getHmacKey } from "./hmac-key";
import { getCryptoKey, makeSignature, verifyWithSecrets } from "./index";
import { signJWT, verifyJWT } from "./jwt";

const secretOf = (label: string) =>
	`${label}-${crypto.randomUUID()}-padding-to-32-chars`;

const hmacImports = (spy: { mock: { calls: unknown[][] } }) =>
	spy.mock.calls.filter(
		(call) => (call[2] as { name?: string } | undefined)?.name === "HMAC",
	);

describe("HMAC key cache", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("imports one key per secret across repeated sign and verify", async () => {
		const secret = secretOf("reuse");
		const spy = vi.spyOn(crypto.subtle, "importKey");
		const hmac = createHMAC("SHA-256", "base64urlnopad");

		const signature = await hmac.sign(await getHmacKey(secret), "payload");
		for (let i = 0; i < 5; i++) {
			expect(
				await hmac.verify(await getHmacKey(secret), "payload", signature),
			).toBe(true);
		}
		await makeSignature("payload", secret);
		await getCryptoKey(secret);
		const token = await signJWT({ sub: "a" }, secret);
		expect((await verifyJWT<{ sub: string }>(token, secret))?.sub).toBe("a");

		expect(hmacImports(spy)).toHaveLength(1);
	});

	it("keeps different secrets apart", async () => {
		const first = secretOf("first");
		const second = secretOf("second");
		const spy = vi.spyOn(crypto.subtle, "importKey");
		const hmac = createHMAC("SHA-256", "base64urlnopad");

		const firstKey = await getHmacKey(first);
		const secondKey = await getHmacKey(second);
		expect(firstKey).not.toBe(secondKey);
		const firstSignature = await hmac.sign(firstKey, "payload");
		const secondSignature = await hmac.sign(secondKey, "payload");
		expect(firstSignature).not.toBe(secondSignature);
		expect(await hmac.verify(secondKey, "payload", firstSignature)).toBe(false);
		expect(hmacImports(spy)).toHaveLength(2);
	});

	it("keeps a recently used key past eviction and drops the least recently used", async () => {
		const promoted = secretOf("promoted");
		const stale = secretOf("stale");
		await getHmacKey(promoted);
		await getHmacKey(stale);
		for (let i = 0; i < 40; i++) {
			await getHmacKey(secretOf("filler"));
		}
		// Promote one entry, then overflow the 64-entry bound.
		await getHmacKey(promoted);
		for (let i = 0; i < 40; i++) {
			await getHmacKey(secretOf("filler"));
		}

		const spy = vi.spyOn(crypto.subtle, "importKey");
		await getHmacKey(promoted);
		expect(hmacImports(spy)).toHaveLength(0);
		await getHmacKey(stale);
		expect(hmacImports(spy)).toHaveLength(1);
	});

	it("shares one import between concurrent calls", async () => {
		const secret = secretOf("concurrent");
		const spy = vi.spyOn(crypto.subtle, "importKey");
		const keys = await Promise.all(
			Array.from({ length: 8 }, () => getHmacKey(secret)),
		);
		expect(new Set(keys).size).toBe(1);
		expect(hmacImports(spy)).toHaveLength(1);
	});

	it("retries after a rejected import", async () => {
		const secret = secretOf("rejected");
		const spy = vi
			.spyOn(crypto.subtle, "importKey")
			.mockRejectedValueOnce(new Error("import failed"));

		await expect(getHmacKey(secret)).rejects.toThrow("import failed");
		const key = await getHmacKey(secret);
		expect(key.type).toBe("secret");
		expect(hmacImports(spy)).toHaveLength(2);
		await getHmacKey(secret);
		expect(hmacImports(spy)).toHaveLength(2);
	});

	it("imports a buffer secret every time", async () => {
		const secret = new TextEncoder().encode(secretOf("buffer"));
		const spy = vi.spyOn(crypto.subtle, "importKey");
		const first = await getHmacKey(secret);
		const second = await getHmacKey(secret);
		expect(first).not.toBe(second);
		expect(hmacImports(spy)).toHaveLength(2);
	});

	it("verifies every rotated secret with one import each", async () => {
		const current = secretOf("current");
		const previous = secretOf("previous");
		const hmac = createHMAC("SHA-256", "base64urlnopad");
		const signature = await hmac.sign(await getHmacKey(previous), "payload");

		const spy = vi.spyOn(crypto.subtle, "importKey");
		const secretConfig = {
			keys: new Map([
				[2, current],
				[1, previous],
			]),
			currentVersion: 2,
		};
		for (let i = 0; i < 3; i++) {
			const result = await verifyWithSecrets(secretConfig, async (secret) =>
				(await hmac.verify(await getHmacKey(secret), "payload", signature))
					? true
					: false,
			);
			expect(result).toEqual({ value: true, current: false });
		}
		// The previous secret was imported before the spy; only the current one is new.
		expect(hmacImports(spy)).toHaveLength(1);
	});

	it("still verifies HS384 tokens through the uncached path", async () => {
		const secret = secretOf("hs384");
		const { SignJWT } = await import("jose");
		const token = await new SignJWT({ sub: "b" })
			.setProtectedHeader({ alg: "HS384" })
			.sign(new TextEncoder().encode(secret));
		const spy = vi.spyOn(crypto.subtle, "importKey");
		expect((await verifyJWT<{ sub: string }>(token, secret))?.sub).toBe("b");
		expect((await verifyJWT<{ sub: string }>(token, secret))?.sub).toBe("b");
		// jose imports the raw secret for each HS384 verification.
		expect(hmacImports(spy)).toHaveLength(2);
		expect(await verifyJWT(token, secretOf("other"))).toBeNull();
	});
});
