import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	signJWT,
	symmetricDecodeJWT,
	symmetricEncodeJWT,
	verifyJWT,
} from "./jwt";

type Claims = { sub: string; iat: number; exp: number };

/**
 * @see https://github.com/better-auth/better-auth/issues/13512
 */
describe("JWT timestamps after 2038-01-19", () => {
	const secret = "secret-at-least-32-characters-long!!";
	const salt = "test-salt";
	const expiresIn = 3600;
	// first second that no longer fits in a signed 32-bit integer
	const date = new Date("2038-01-19T03:14:08.000Z");
	const nowSeconds = date.getTime() / 1000;

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(date);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("symmetricEncodeJWT sets an exp past the 32-bit limit", async () => {
		const token = await symmetricEncodeJWT(
			{ sub: "user-1" },
			secret,
			salt,
			expiresIn,
		);
		const payload = await symmetricDecodeJWT<Claims>(token, secret, salt);
		expect(payload?.sub).toBe("user-1");
		expect(payload?.iat).toBe(nowSeconds);
		expect(payload?.exp).toBe(nowSeconds + expiresIn);
	});

	it("signJWT sets an exp past the 32-bit limit", async () => {
		const token = await signJWT({ sub: "user-1" }, secret, expiresIn);
		const payload = await verifyJWT<Claims>(token, secret);
		expect(payload?.sub).toBe("user-1");
		expect(payload?.iat).toBe(nowSeconds);
		expect(payload?.exp).toBe(nowSeconds + expiresIn);
	});
});
