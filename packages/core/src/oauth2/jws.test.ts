import { afterEach, describe, expect, it, vi } from "vitest";
import { runtimeCanVerifyJws } from "./jws";

/**
 * @see https://wicg.github.io/webcrypto-modern-algos/#SubtleCrypto-method-supports
 */
describe("runtimeCanVerifyJws", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("accepts default algorithms and Ed25519 without a WebCrypto capability check", () => {
		const supports = vi.fn(() => false);
		vi.stubGlobal("SubtleCrypto", { supports });

		expect(runtimeCanVerifyJws("ES256")).toBe(true);
		expect(runtimeCanVerifyJws("Ed25519")).toBe(true);
		expect(supports).not.toHaveBeenCalled();
	});

	it("should ask WebCrypto whether it can verify ML-DSA", () => {
		const supports = vi.fn(
			(_operation: string, algorithm: unknown) => algorithm === "ML-DSA-65",
		);
		vi.stubGlobal("SubtleCrypto", { supports });

		expect(runtimeCanVerifyJws("ML-DSA-65")).toBe(true);
		expect(runtimeCanVerifyJws("ML-DSA-87")).toBe(false);
		expect(supports).toHaveBeenCalledWith("verify", "ML-DSA-65");
	});

	it("should reject a name WebCrypto does not recognize", () => {
		const supports = vi.fn(() => false);
		vi.stubGlobal("SubtleCrypto", { supports });

		expect(runtimeCanVerifyJws("ES256K")).toBe(false);
		expect(supports).toHaveBeenCalledWith("verify", "ES256K");
	});

	it("should reject ML-DSA when WebCrypto has no supports()", () => {
		vi.stubGlobal("SubtleCrypto", {});

		expect(runtimeCanVerifyJws("ML-DSA-65")).toBe(false);
	});
});
