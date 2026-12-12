import { CompactSign, exportJWK, generateKeyPair } from "jose";
import { describe, expect, it } from "vitest";
import {
	readHeaderString,
	serializeCookieAttributes,
	toRefreshInitiators,
	verifyRefreshProof,
	verifyRegistrationProof,
} from "../src/protocol";

async function createSigner() {
	const { privateKey, publicKey } = await generateKeyPair("ES256", {
		extractable: true,
	});
	const jwk = await exportJWK(publicKey);
	const sign = (payload: unknown, header: Record<string, unknown> = {}) =>
		new CompactSign(new TextEncoder().encode(JSON.stringify(payload)))
			.setProtectedHeader({ alg: "ES256", typ: "dbsc+jwt", ...header })
			.sign(privateKey);
	return { jwk, sign };
}

describe("serializeCookieAttributes", () => {
	it("describes the cookie as the serializer sets it", () => {
		expect(
			serializeCookieAttributes("better-auth.dbsc_x", {
				path: "/",
				httpOnly: true,
				sameSite: "none",
			}),
		).toBe("Path=/; HttpOnly; Secure; SameSite=None");
		expect(
			serializeCookieAttributes("__Secure-better-auth.dbsc_x", {
				path: "/",
				httpOnly: true,
				sameSite: "lax",
			}),
		).toBe("Path=/; HttpOnly; Secure; SameSite=Lax");
		expect(
			serializeCookieAttributes("__Host-better-auth.dbsc_x", {
				domain: "example.com",
				path: "/",
				httpOnly: true,
				sameSite: "lax",
				maxAge: 600,
			}),
		).toBe("Path=/; HttpOnly; Secure; SameSite=Lax");
	});
});

describe("toRefreshInitiators", () => {
	it("keeps trusted hosts on the auth host's site, with or without a scheme", () => {
		expect(
			toRefreshInitiators(
				[
					"https://app.example.com",
					"*.example.com",
					"https://api.example.com",
					"https://appleid.apple.com",
					"https://app-*.example.com",
					"myapp://",
				],
				"https://api.example.com",
			),
		).toEqual(["app.example.com", "*.example.com"]);
	});

	it("keeps an app on another port of the auth host", () => {
		expect(
			toRefreshInitiators(
				["https://localhost:8443", "https://localhost:3000"],
				"https://localhost:8443",
			),
		).toEqual(["localhost"]);
		expect(
			toRefreshInitiators(["https://localhost:8443"], "https://localhost:8443"),
		).toEqual([]);
	});

	it("uses the public suffix list to decide what counts as the same site", () => {
		expect(
			toRefreshInitiators(
				[
					"https://app.example.co.uk",
					"https://evil.co.uk",
					"https://other-app.vercel.app",
				],
				"https://api.example.co.uk",
			),
		).toEqual(["app.example.co.uk"]);
		expect(
			toRefreshInitiators(
				["https://other-app.vercel.app"],
				"https://my-app.vercel.app",
			),
		).toEqual([]);
	});
});

describe("readHeaderString", () => {
	it("accepts quoted and raw values", () => {
		expect(readHeaderString('"a\\"b"')).toBe('a"b');
		expect(readHeaderString('"a\\\\b"')).toBe("a\\b");
		expect(readHeaderString("raw")).toBe("raw");
		expect(readHeaderString(null)).toBeNull();
	});

	it("ignores structured-field parameters after the value", () => {
		expect(readHeaderString('"abc";foo=1')).toBe("abc");
		expect(readHeaderString('"a;b" ; foo="x"')).toBe("a;b");
		expect(readHeaderString("abc;foo=1")).toBe("abc");
		expect(readHeaderString("abc ;foo")).toBe("abc");
	});

	it("refuses empty, unterminated, and malformed strings", () => {
		expect(readHeaderString("")).toBeNull();
		expect(readHeaderString('""')).toBeNull();
		expect(readHeaderString(";foo=1")).toBeNull();
		expect(readHeaderString('"abc')).toBeNull();
		expect(readHeaderString('"abc"def')).toBeNull();
		expect(readHeaderString('"a\\bc"')).toBeNull();
	});
});

describe("verifyRegistrationProof", () => {
	it("requires the signed challenge to be a string", async () => {
		const { jwk, sign } = await createSigner();
		expect(
			await verifyRegistrationProof(await sign({ jti: "challenge" }, { jwk })),
		).toMatchObject({ jti: "challenge" });
		expect(
			await verifyRegistrationProof(
				await sign({ jti: ["challenge"] }, { jwk }),
			),
		).toBeNull();
	});
});

describe("verifyRefreshProof", () => {
	it("returns the signed challenge from a proof made with the stored key", async () => {
		const { jwk, sign } = await createSigner();
		expect(
			await verifyRefreshProof(await sign({ jti: "challenge" }), jwk),
		).toBe("challenge");
	});

	it("refuses a proof that carries its own key or a non-string challenge", async () => {
		const { jwk, sign } = await createSigner();
		expect(
			await verifyRefreshProof(await sign({ jti: "challenge" }, { jwk }), jwk),
		).toBeNull();
		expect(await verifyRefreshProof(await sign({ jti: 1 }), jwk)).toBeNull();
	});
});
