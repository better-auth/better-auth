import { SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import { hasMismatchedRefreshedIdTokenSubject } from "./id-token-subject";

const key = new Uint8Array(32);

async function makeJwt(claims: Record<string, unknown>) {
	return new SignJWT(claims).setProtectedHeader({ alg: "HS256" }).sign(key);
}

/**
 * @see https://openid.net/specs/openid-connect-core-1_0.html#RefreshTokenResponse
 */
describe("hasMismatchedRefreshedIdTokenSubject", () => {
	it("rejects refreshed ID tokens that omit, blank, or change iss", async () => {
		const stored = await makeJwt({
			sub: "user-1",
			iss: "https://issuer.example",
		});

		expect(
			hasMismatchedRefreshedIdTokenSubject(
				stored,
				await makeJwt({ sub: "user-1", iss: "https://issuer.example" }),
			),
		).toBe(false);
		expect(
			hasMismatchedRefreshedIdTokenSubject(
				stored,
				await makeJwt({ sub: "user-1" }),
			),
		).toBe(true);
		expect(
			hasMismatchedRefreshedIdTokenSubject(
				stored,
				await makeJwt({ sub: "user-1", iss: "   " }),
			),
		).toBe(true);
		expect(
			hasMismatchedRefreshedIdTokenSubject(
				stored,
				await makeJwt({ sub: "user-1", iss: "https://other.example" }),
			),
		).toBe(true);
	});

	it("normalizes and compares safe-integer numeric sub claims", async () => {
		const stored = await makeJwt({
			sub: 12345,
			iss: "https://issuer.example",
		});

		expect(
			hasMismatchedRefreshedIdTokenSubject(
				stored,
				await makeJwt({ sub: 12345, iss: "https://issuer.example" }),
			),
		).toBe(false);
		expect(
			hasMismatchedRefreshedIdTokenSubject(
				stored,
				await makeJwt({ sub: "12345", iss: "https://issuer.example" }),
			),
		).toBe(false);
		expect(
			hasMismatchedRefreshedIdTokenSubject(
				stored,
				await makeJwt({ sub: 67890, iss: "https://issuer.example" }),
			),
		).toBe(true);
		expect(
			hasMismatchedRefreshedIdTokenSubject(
				stored,
				await makeJwt({ iss: "https://issuer.example" }),
			),
		).toBe(true);
		expect(
			hasMismatchedRefreshedIdTokenSubject(
				stored,
				await makeJwt({
					sub: Number.MAX_SAFE_INTEGER + 1,
					iss: "https://issuer.example",
				}),
			),
		).toBe(true);
	});

	it("rejects refresh when the stored ID token has a present but unusable sub or iss claim", async () => {
		const validNext = await makeJwt({
			sub: "user-1",
			iss: "https://issuer.example",
		});

		for (const invalidSub of [
			"",
			"   ",
			Number.MAX_SAFE_INTEGER + 1,
			true,
			{ id: "user-1" },
		]) {
			const stored = await makeJwt({
				sub: invalidSub,
				iss: "https://issuer.example",
			});
			expect(hasMismatchedRefreshedIdTokenSubject(stored, validNext)).toBe(
				true,
			);
		}

		for (const invalidIss of ["", "   ", 123, true]) {
			const stored = await makeJwt({
				sub: "user-1",
				iss: invalidIss,
			});
			expect(hasMismatchedRefreshedIdTokenSubject(stored, validNext)).toBe(
				true,
			);
		}
	});

	it("rejects an undecodable refreshed ID token when the stored ID token decoded as a JWT", async () => {
		const stored = await makeJwt({
			sub: "user-1",
			iss: "https://issuer.example",
		});

		expect(
			hasMismatchedRefreshedIdTokenSubject(stored, "not-a-jwt-token"),
		).toBe(true);
		expect(
			hasMismatchedRefreshedIdTokenSubject("opaque-stored-token", "not-a-jwt"),
		).toBe(false);
	});

	it("rejects mismatched Entra oid and tid claims", async () => {
		const stored = await makeJwt({
			sub: "user-1",
			iss: "https://login.microsoftonline.com/tenant-1/v2.0",
			oid: "oid-1",
			tid: "tenant-1",
		});

		expect(
			hasMismatchedRefreshedIdTokenSubject(
				stored,
				await makeJwt({
					sub: "user-1",
					iss: "https://login.microsoftonline.com/tenant-1/v2.0",
					oid: "oid-2",
					tid: "tenant-1",
				}),
			),
		).toBe(true);
		expect(
			hasMismatchedRefreshedIdTokenSubject(
				stored,
				await makeJwt({
					sub: "user-1",
					iss: "https://login.microsoftonline.com/tenant-1/v2.0",
					oid: "oid-1",
					tid: "tenant-2",
				}),
			),
		).toBe(true);
	});
});
