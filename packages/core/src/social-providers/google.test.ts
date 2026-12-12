import { exportJWK, generateKeyPair, generateSecret, SignJWT } from "jose";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	expectTypeOf,
	it,
	vi,
} from "vitest";

vi.mock("@better-fetch/fetch", () => ({
	betterFetch: vi.fn(),
}));

import { betterFetch } from "@better-fetch/fetch";

import { verifyProviderIdToken } from "../oauth2";
import type { GoogleProfile } from "./google";
import { google, verifyGoogleIdToken } from "./google";

const mockedBetterFetch = vi.mocked(betterFetch);

const CLIENT_ID = "google-client-id";
const CLIENT_SECRET = "google-client-secret";

async function createSignedGoogleToken(
	payload: Record<string, unknown>,
	options: { kid?: string | null } = {},
) {
	const { publicKey, privateKey } = await generateKeyPair("RS256", {
		extractable: true,
	});
	const publicJWK = await exportJWK(publicKey);
	publicJWK.kid = options.kid ?? "test-google-key";
	publicJWK.alg = "RS256";
	publicJWK.use = "sig";
	const protectedHeader =
		options.kid === null
			? ({ alg: "RS256" } as const)
			: ({ alg: "RS256", kid: publicJWK.kid } as const);

	const token = await new SignJWT({
		sub: "google-user-123",
		email: "user@example.com",
		email_verified: true,
		name: "Workspace User",
		picture: "https://example.com/avatar.png",
		...payload,
	})
		.setProtectedHeader(protectedHeader)
		.setIssuer("https://accounts.google.com")
		.setAudience(CLIENT_ID)
		.setIssuedAt()
		.setExpirationTime("1h")
		.sign(privateKey);

	return { publicJWK, token };
}

// decodeJwt (used by getUserInfo) does not verify the signature, so a plain
// encoded JWT is enough for the profile path.
async function encodeGoogleToken(payload: Record<string, unknown>) {
	const { token } = await createSignedGoogleToken(payload);
	return token;
}

describe("google hosted domain (hd) enforcement", () => {
	beforeEach(() => {
		mockedBetterFetch.mockReset();
	});

	describe("idToken.verifyClaims", () => {
		it("accepts a token whose hd claim matches the configured hd", () => {
			const provider = google({
				clientId: CLIENT_ID,
				clientSecret: CLIENT_SECRET,
				hd: "example.com",
			});

			expect(provider.idToken?.verifyClaims?.({ hd: "example.com" })).toBe(
				true,
			);
		});

		it("rejects a token whose hd claim does not match", () => {
			const provider = google({
				clientId: CLIENT_ID,
				clientSecret: CLIENT_SECRET,
				hd: "example.com",
			});

			expect(provider.idToken?.verifyClaims?.({ hd: "other.com" })).toBe(false);
		});

		it("rejects a token missing the hd claim when hd is configured", () => {
			const provider = google({
				clientId: CLIENT_ID,
				clientSecret: CLIENT_SECRET,
				hd: "example.com",
			});

			expect(provider.idToken?.verifyClaims?.({})).toBe(false);
		});

		it("accepts any Workspace hd when hd is configured as a wildcard", () => {
			const provider = google({
				clientId: CLIENT_ID,
				clientSecret: CLIENT_SECRET,
				hd: "*",
			});

			expect(provider.idToken?.verifyClaims?.({ hd: "example.com" })).toBe(
				true,
			);
		});

		it("rejects a token missing the hd claim when hd is configured as a wildcard", () => {
			const provider = google({
				clientId: CLIENT_ID,
				clientSecret: CLIENT_SECRET,
				hd: "*",
			});

			expect(provider.idToken?.verifyClaims?.({})).toBe(false);
		});

		it("does not define an hd claim verifier when hd is not configured", () => {
			const provider = google({
				clientId: CLIENT_ID,
				clientSecret: CLIENT_SECRET,
			});

			expect(provider.idToken?.verifyClaims).toBeUndefined();
		});
	});

	describe("getUserInfo", () => {
		it("returns the user when the hd claim matches", async () => {
			const idToken = await encodeGoogleToken({ hd: "example.com" });
			const provider = google({
				clientId: CLIENT_ID,
				clientSecret: CLIENT_SECRET,
				hd: "example.com",
			});

			const result = await provider.getUserInfo({
				idToken,
				accessToken: "access",
			});
			expect(result?.user.email).toBe("user@example.com");
		});

		it("returns null when the hd claim does not match", async () => {
			const idToken = await encodeGoogleToken({ hd: "other.com" });
			const provider = google({
				clientId: CLIENT_ID,
				clientSecret: CLIENT_SECRET,
				hd: "example.com",
			});

			const result = await provider.getUserInfo({
				idToken,
				accessToken: "access",
			});
			expect(result).toBeNull();
		});

		it("returns null when the hd claim is missing and hd is configured", async () => {
			const idToken = await encodeGoogleToken({});
			const provider = google({
				clientId: CLIENT_ID,
				clientSecret: CLIENT_SECRET,
				hd: "example.com",
			});

			const result = await provider.getUserInfo({
				idToken,
				accessToken: "access",
			});
			expect(result).toBeNull();
		});

		it("returns the user for any Workspace hd when hd is configured as a wildcard", async () => {
			const idToken = await encodeGoogleToken({ hd: "example.com" });
			const provider = google({
				clientId: CLIENT_ID,
				clientSecret: CLIENT_SECRET,
				hd: "*",
			});

			const result = await provider.getUserInfo({
				idToken,
				accessToken: "access",
			});
			expect(result?.user.email).toBe("user@example.com");
		});

		it("returns null when the hd claim is missing and hd is configured as a wildcard", async () => {
			const idToken = await encodeGoogleToken({});
			const provider = google({
				clientId: CLIENT_ID,
				clientSecret: CLIENT_SECRET,
				hd: "*",
			});

			const result = await provider.getUserInfo({
				idToken,
				accessToken: "access",
			});
			expect(result).toBeNull();
		});

		it("returns the user regardless of hd when hd is not configured", async () => {
			const idToken = await encodeGoogleToken({ hd: "anything.com" });
			const provider = google({
				clientId: CLIENT_ID,
				clientSecret: CLIENT_SECRET,
			});

			const result = await provider.getUserInfo({
				idToken,
				accessToken: "access",
			});
			expect(result?.user.email).toBe("user@example.com");
		});
	});
});

describe("verifyGoogleIdToken", () => {
	const mockedFetch = vi.fn();

	beforeEach(() => {
		mockedBetterFetch.mockReset();
		mockedFetch.mockReset();
		vi.stubGlobal("fetch", mockedFetch);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("verifies an id token without requiring a kid header even when several RS256 keys match", async () => {
		const { publicJWK: otherKey } = await createSignedGoogleToken(
			{},
			{ kid: "other-google-key" },
		);
		const { publicJWK, token } = await createSignedGoogleToken(
			{},
			{ kid: null },
		);
		mockedFetch.mockResolvedValueOnce(
			Response.json({ keys: [otherKey, publicJWK] }),
		);

		const payload = await verifyGoogleIdToken({
			token,
			audience: CLIENT_ID,
		});

		expect(payload?.sub).toBe("google-user-123");
	});

	it("verifies a kid-less id token through the google() provider when multiple RS256 keys match", async () => {
		const { publicJWK: otherKey } = await createSignedGoogleToken(
			{},
			{ kid: "other-google-key" },
		);
		const { publicJWK, token } = await createSignedGoogleToken(
			{ hd: "example.com" },
			{ kid: null },
		);
		mockedFetch.mockResolvedValueOnce(
			Response.json({ keys: [otherKey, publicJWK] }),
		);

		const provider = google({
			clientId: CLIENT_ID,
			clientSecret: CLIENT_SECRET,
			hd: "example.com",
		});

		await expect(verifyProviderIdToken(provider, token)).resolves.toBe(true);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11636
	 */
	it("accepts a token whose nbf is a few seconds ahead of the server clock", async () => {
		const { publicJWK, token } = await createSignedGoogleToken({
			nbf: Math.floor(Date.now() / 1000) + 5,
		});
		mockedFetch.mockResolvedValueOnce(Response.json({ keys: [publicJWK] }));

		const payload = await verifyGoogleIdToken({ token, audience: CLIENT_ID });

		expect(payload?.sub).toBe("google-user-123");
	});

	it("reads the key set from a jwksEndpoint override", async () => {
		const { publicJWK, token } = await createSignedGoogleToken({});
		mockedFetch.mockResolvedValueOnce(Response.json({ keys: [publicJWK] }));

		const payload = await verifyGoogleIdToken({
			token,
			audience: CLIENT_ID,
			jwksEndpoint: "https://emulator.example.com/certs",
		});

		expect(payload?.sub).toBe("google-user-123");
		expect(mockedFetch).toHaveBeenCalledWith(
			"https://emulator.example.com/certs",
			expect.anything(),
		);
	});

	it("rejects tokens signed with symmetric algorithms before fetching Google keys", async () => {
		const secret = await generateSecret("HS256");
		const token = await new SignJWT({
			sub: "google-user-123",
			email: "user@example.com",
		})
			.setProtectedHeader({ alg: "HS256" })
			.setIssuer("https://accounts.google.com")
			.setAudience(CLIENT_ID)
			.setIssuedAt()
			.setExpirationTime("1h")
			.sign(secret);

		const payload = await verifyGoogleIdToken({
			token,
			audience: CLIENT_ID,
		});

		expect(payload).toBeNull();
		expect(mockedFetch).not.toHaveBeenCalled();
	});

	it("fetches keys per call without retaining a persistent module cache", async () => {
		const { publicJWK, token } = await createSignedGoogleToken({});
		mockedFetch.mockImplementation(async () =>
			Response.json({ keys: [publicJWK] }),
		);

		const first = await verifyGoogleIdToken({ token, audience: CLIENT_ID });
		const second = await verifyGoogleIdToken({ token, audience: CLIENT_ID });

		expect(first?.sub).toBe("google-user-123");
		expect(second?.sub).toBe("google-user-123");
		expect(mockedFetch).toHaveBeenCalledTimes(2);
	});
});

/**
 * @see https://developers.google.com/identity/openid-connect/openid-connect#an-id-tokens-payload
 * @see https://github.com/googleapis/google-auth-library-nodejs/blob/ebf9beda30f251da6adb9ec0bf943019ea0171c5/src/auth/loginticket.ts#L63-L168
 */
describe("Google optional profile claims", () => {
	it("defaults missing verification to false and preserves raw claims", async () => {
		const profile = {
			aud: CLIENT_ID,
			iss: "https://accounts.google.com",
			sub: "google-user-123",
			iat: 1700000000,
			exp: 1700003600,
		} satisfies GoogleProfile;
		const idToken = await encodeGoogleToken({
			...profile,
			email: undefined,
			email_verified: undefined,
			name: undefined,
			picture: undefined,
		});
		const provider = google({
			clientId: CLIENT_ID,
			clientSecret: CLIENT_SECRET,
			disableDefaultScope: true,
			scope: ["openid"],
			mapProfileToUser(claims) {
				expectTypeOf(claims.email_verified).toEqualTypeOf<
					boolean | undefined
				>();
				expect(claims).not.toHaveProperty("email_verified");
				return {
					name: claims.name ?? "Mapped User",
					email: claims.email ?? `${claims.sub}@example.com`,
				};
			},
		});
		const result = await provider.getUserInfo({ idToken });

		expect(result?.user).toMatchObject({
			name: "Mapped User",
			email: "google-user-123@example.com",
			emailVerified: false,
		});
		expect(result?.data).not.toHaveProperty("email_verified");
		expect(provider.accountSubject({ tokens: { idToken }, profile })).toBe(
			"google-user-123",
		);
	});

	it.each([true, false])(
		"keeps verification %s when name and picture are absent",
		async (verified) => {
			const idToken = await encodeGoogleToken({
				email_verified: verified,
				name: undefined,
				picture: undefined,
			});
			const result = await google({
				clientId: CLIENT_ID,
				clientSecret: CLIENT_SECRET,
			}).getUserInfo({ idToken });

			expect(result?.user.emailVerified).toBe(verified);
			expect(result?.user.name).toBeUndefined();
			expect(result?.user.image).toBeUndefined();
			expect(result?.data.email_verified).toBe(verified);
		},
	);
});
