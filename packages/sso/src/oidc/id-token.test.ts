import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertOIDCAuthorizedParty, validateOIDCIdToken } from "./discovery";

describe("OIDC authorized party validation", () => {
	it("accepts the configured client as azp for a multi-audience token", () => {
		expect(() =>
			assertOIDCAuthorizedParty(
				{ aud: ["workforce-client", "api"], azp: "workforce-client" },
				"workforce-client",
			),
		).not.toThrow();
	});

	it.each([
		[{ aud: ["workforce-client", "api"] }, "missing azp"],
		[
			{ aud: ["workforce-client", "api"], azp: "another-client" },
			"incorrect azp",
		],
		[{ aud: "workforce-client", azp: "another-client" }, "incorrect azp"],
	])(
		"rejects %s (%s)",
		(payload: {
			aud: string | string[];
			azp?: string;
		}, _label) => {
			expect(() =>
				assertOIDCAuthorizedParty(payload, "workforce-client"),
			).toThrow("OIDC ID token authorized party does not match the client");
		},
	);
});

/**
 * @see https://openid.net/specs/openid-connect-core-1_0.html#IDTokenValidation
 */
describe("OIDC ID token claim validation", async () => {
	const jwksEndpoint = "https://idp.example.com/jwks";
	const issuer = "https://idp.example.com";
	const clientId = "workforce-client";
	const { publicKey, privateKey } = await generateKeyPair("RS256");
	const jwks = { keys: [{ ...(await exportJWK(publicKey)), alg: "RS256" }] };

	const signIdToken = (claims: { exp?: string; iat?: boolean }) => {
		const jwt = new SignJWT({})
			.setProtectedHeader({ alg: "RS256" })
			.setIssuer(issuer)
			.setAudience(clientId)
			.setSubject("user-1");
		if (claims.exp) jwt.setExpirationTime(claims.exp);
		if (claims.iat) jwt.setIssuedAt();
		return jwt.sign(privateKey);
	};
	const validate = (token: string, audience = clientId) =>
		validateOIDCIdToken(
			token,
			jwksEndpoint,
			{
				audience,
				issuer,
			},
			() => true,
		);

	beforeEach(() => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json(jwks)),
		);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("accepts an ID token with exp and iat", async () => {
		const token = await signIdToken({ exp: "5m", iat: true });

		await expect(validate(token)).resolves.toMatchObject({
			payload: { sub: "user-1" },
		});
	});

	it.each([
		{ claim: "exp", claims: { iat: true } },
		{ claim: "iat", claims: { exp: "5m" } },
	])("rejects an ID token without $claim", async ({ claim, claims }) => {
		const token = await signIdToken(claims);

		await expect(validate(token)).rejects.toThrow(`"${claim}" claim`);
	});

	it("rejects an ID token when the provider has no client ID", async () => {
		const token = await signIdToken({ exp: "5m", iat: true });

		await expect(validate(token, "")).rejects.toThrow(
			"ID token audience is not configured",
		);
	});
});

describe("OIDC JWKS caching", async () => {
	const issuer = "https://idp.example.com";
	const clientId = "workforce-client";
	const first = await generateKeyPair("RS256");
	const second = await generateKeyPair("RS256");
	const firstJwk = {
		...(await exportJWK(first.publicKey)),
		alg: "RS256",
		kid: "k1",
	};
	const secondJwk = {
		...(await exportJWK(second.publicKey)),
		alg: "RS256",
		kid: "k2",
	};

	const sign = (privateKey: CryptoKey, kid: string) =>
		new SignJWT({})
			.setProtectedHeader({ alg: "RS256", kid })
			.setIssuer(issuer)
			.setAudience(clientId)
			.setSubject("user-1")
			.setExpirationTime("5m")
			.setIssuedAt()
			.sign(privateKey);
	const validate = (token: string, endpoint: string) =>
		validateOIDCIdToken(
			token,
			endpoint,
			{ audience: clientId, issuer },
			() => true,
		);

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("fetches the JWKS once across consecutive sign-ins", async () => {
		const fetchMock = vi.fn(async () => Response.json({ keys: [firstJwk] }));
		vi.stubGlobal("fetch", fetchMock);
		const endpoint = "https://idp.example.com/jwks-once";

		await validate(await sign(first.privateKey, "k1"), endpoint);
		await validate(await sign(first.privateKey, "k1"), endpoint);

		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("keeps separate caches per JWKS endpoint", async () => {
		const fetchMock = vi.fn(async () => Response.json({ keys: [firstJwk] }));
		vi.stubGlobal("fetch", fetchMock);

		await validate(
			await sign(first.privateKey, "k1"),
			"https://idp.example.com/jwks-a",
		);
		await validate(
			await sign(first.privateKey, "k1"),
			"https://idp.example.com/jwks-b",
		);

		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("refetches for an unknown kid only after the cooldown", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		let keys = [firstJwk];
		const fetchMock = vi.fn(async () => Response.json({ keys }));
		vi.stubGlobal("fetch", fetchMock);
		const endpoint = "https://idp.example.com/jwks-rotate";

		await validate(await sign(first.privateKey, "k1"), endpoint);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		keys = [firstJwk, secondJwk];
		const rotated = await sign(second.privateKey, "k2");
		await expect(validate(rotated, endpoint)).rejects.toThrow();
		expect(fetchMock).toHaveBeenCalledTimes(1);

		vi.setSystemTime(Date.now() + 31_000);
		await expect(validate(rotated, endpoint)).resolves.toMatchObject({
			payload: { sub: "user-1" },
		});
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("keeps a frequently used endpoint cached when others are evicted", async () => {
		const seen = new Map<string, number>();
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input instanceof Request ? input.url : input);
				seen.set(url, (seen.get(url) ?? 0) + 1);
				return Response.json({ keys: [firstJwk] });
			}),
		);
		const hot = "https://idp.example.com/jwks-hot";
		const token = await sign(first.privateKey, "k1");

		await validate(token, hot);
		for (let i = 0; i < 120; i++) {
			await validate(token, `https://idp.example.com/jwks-lru-${i}`);
			await validate(token, hot);
		}

		expect(seen.get(hot)).toBe(1);
	});
});

describe("OIDC JWKS refresh for tokens without kid", async () => {
	const issuer = "https://idp.example.com";
	const clientId = "workforce-client";
	const first = await generateKeyPair("RS256");
	const second = await generateKeyPair("RS256");
	const attacker = await generateKeyPair("RS256");
	const firstJwk = { ...(await exportJWK(first.publicKey)), alg: "RS256" };
	const secondJwk = { ...(await exportJWK(second.publicKey)), alg: "RS256" };

	const signWithoutKid = (privateKey: CryptoKey) =>
		new SignJWT({})
			.setProtectedHeader({ alg: "RS256" })
			.setIssuer(issuer)
			.setAudience(clientId)
			.setSubject("user-1")
			.setExpirationTime("5m")
			.setIssuedAt()
			.sign(privateKey);
	const validate = (token: string, endpoint: string) =>
		validateOIDCIdToken(
			token,
			endpoint,
			{ audience: clientId, issuer },
			() => true,
		);

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("refreshes the keys once and retries after a rotation", async () => {
		let keys = [firstJwk];
		const fetchMock = vi.fn(async () => Response.json({ keys }));
		vi.stubGlobal("fetch", fetchMock);
		const endpoint = "https://idp.example.com/jwks-nokid-rotate";

		await validate(await signWithoutKid(first.privateKey), endpoint);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		keys = [secondJwk];
		await expect(
			validate(await signWithoutKid(second.privateKey), endpoint),
		).resolves.toMatchObject({ payload: { sub: "user-1" } });
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("does not refetch for forged tokens inside the cooldown", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const fetchMock = vi.fn(async () => Response.json({ keys: [firstJwk] }));
		vi.stubGlobal("fetch", fetchMock);
		const endpoint = "https://idp.example.com/jwks-nokid-forged";

		await validate(await signWithoutKid(first.privateKey), endpoint);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		const forged = await signWithoutKid(attacker.privateKey);
		await expect(validate(forged, endpoint)).rejects.toThrow();
		expect(fetchMock).toHaveBeenCalledTimes(2);

		await expect(validate(forged, endpoint)).rejects.toThrow();
		await expect(validate(forged, endpoint)).rejects.toThrow();
		expect(fetchMock).toHaveBeenCalledTimes(2);

		vi.setSystemTime(Date.now() + 31_000);
		await expect(validate(forged, endpoint)).rejects.toThrow();
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});
});
