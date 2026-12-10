import type { JWK, JWTPayload } from "jose";
import { base64url, exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DpopReplayStore } from "./dpop";
import {
	createDpopReplayStore,
	createInMemoryDpopReplayStore,
	deriveDpopAth,
	deriveDpopJkt,
	enforceDpopBinding,
	getConfirmationJkt,
	verifyDpopProof,
} from "./dpop";
import { verifyAccessTokenRequest, verifyBearerToken } from "./verify";

const method = "GET";
const url = "https://api.example.com/resource";
const accessToken = "access-token-value";
const nowSeconds = 1_700_000_000;
const issuer = "https://issuer.example.com";

async function createProof(
	overrides: {
		accessToken?: string;
		alg?: string;
		headerJwk?: JWK;
		htm?: string;
		htu?: string;
		iat?: number;
		jti?: string;
		privateKey?: CryptoKey;
		publicJwk?: JWK;
	} = {},
) {
	const alg = overrides.alg ?? "ES256";
	const keyPair = overrides.privateKey
		? undefined
		: await generateKeyPair(alg, { extractable: true });
	const privateKey = overrides.privateKey ?? keyPair?.privateKey;
	if (!privateKey) {
		throw new Error("missing private key");
	}
	const publicJwk =
		overrides.publicJwk ??
		(keyPair ? await exportJWK(keyPair.publicKey) : undefined);
	if (!publicJwk) {
		throw new Error("missing public jwk");
	}
	const proofAccessToken = overrides.accessToken;
	return new SignJWT({
		jti: overrides.jti ?? "proof-jti",
		htm: overrides.htm ?? method,
		htu: overrides.htu ?? url,
		iat: overrides.iat ?? nowSeconds,
		...(proofAccessToken ? { ath: await deriveDpopAth(proofAccessToken) } : {}),
	})
		.setProtectedHeader({
			typ: "dpop+jwt",
			alg,
			jwk: overrides.headerJwk ?? publicJwk,
		})
		.sign(privateKey);
}

function mockIntrospectionResponse(payload: JWTPayload & { active: boolean }) {
	return vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
		return new Response(JSON.stringify(payload), {
			headers: { "Content-Type": "application/json" },
		});
	});
}

function remoteVerifyOptions() {
	return {
		verifyOptions: {
			issuer,
			audience: url,
		},
		remoteVerify: {
			introspectUrl: `${issuer}/oauth2/introspect`,
			clientId: "resource-server",
			clientSecret: "resource-secret",
			force: true,
		},
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("verifyDpopProof", () => {
	it("verifies a token-endpoint proof and returns the JWK thumbprint", async () => {
		const { privateKey, publicKey } = await generateKeyPair("ES256", {
			extractable: true,
		});
		const publicJwk = await exportJWK(publicKey);
		const proofJwt = await createProof({ privateKey, publicJwk });
		const proof = await verifyDpopProof({
			proofJwt,
			method,
			url,
			nowSeconds,
		});

		expect(proof.jkt).toBe(await deriveDpopJkt(publicJwk));
		expect(proof.htm).toBe(method);
		expect(proof.htu).toBe(url);
	});

	it("requires ath when validating a protected resource request", async () => {
		const proofJwt = await createProof();

		await expect(
			verifyDpopProof({
				proofJwt,
				method,
				url,
				accessToken,
				requireAth: true,
				nowSeconds,
			}),
		).rejects.toMatchObject({
			code: "invalid_dpop_proof",
			message: "DPoP proof must include an ath claim",
		});
	});

	it("accepts a resource proof bound to the access token hash", async () => {
		const proofJwt = await createProof({ accessToken });

		const proof = await verifyDpopProof({
			proofJwt,
			method,
			url,
			accessToken,
			requireAth: true,
			nowSeconds,
		});

		expect(proof.ath).toBe(await deriveDpopAth(accessToken));
	});

	it("rejects proof reuse within the replay window", async () => {
		const replayStore = createInMemoryDpopReplayStore();
		const proofJwt = await createProof({ accessToken });
		const options = {
			proofJwt,
			method,
			url,
			accessToken,
			requireAth: true,
			nowSeconds,
			replayStore,
		};

		await verifyDpopProof(options);
		await expect(verifyDpopProof(options)).rejects.toMatchObject({
			code: "invalid_dpop_proof",
			message: "DPoP proof jti has already been used",
		});
	});

	it("rejects method mismatch and private JWK material", async () => {
		const keyPair = await generateKeyPair("ES256", { extractable: true });
		const privateJwk = await exportJWK(keyPair.privateKey);
		const publicJwk = await exportJWK(keyPair.publicKey);
		const wrongMethodProof = await createProof({
			privateKey: keyPair.privateKey,
			publicJwk,
			htm: "POST",
		});
		const privateHeaderProof = await createProof({
			privateKey: keyPair.privateKey,
			publicJwk,
			headerJwk: privateJwk,
			jti: "private-jwk",
		});

		await expect(
			verifyDpopProof({
				proofJwt: wrongMethodProof,
				method,
				url,
				nowSeconds,
			}),
		).rejects.toMatchObject({
			code: "invalid_dpop_proof",
			message: "DPoP proof htm does not match the request method",
		});
		await expect(
			verifyDpopProof({
				proofJwt: privateHeaderProof,
				method,
				url,
				nowSeconds,
			}),
		).rejects.toMatchObject({
			code: "invalid_dpop_proof",
			message: "DPoP proof jwk must not contain private key material",
		});
	});

	/**
	 * @see https://www.rfc-editor.org/rfc/rfc9964#section-3.1
	 */
	it("rejects an AKP header jwk carrying its private seed", async () => {
		const encode = (value: object) =>
			base64url.encode(new TextEncoder().encode(JSON.stringify(value)));
		const header = encode({
			typ: "dpop+jwt",
			alg: "ML-DSA-65",
			jwk: { kty: "AKP", alg: "ML-DSA-65", pub: "public", priv: "private" },
		});
		const payload = encode({ jti: "akp-private", htm: method, htu: url });
		const proofJwt = `${header}.${payload}.${encode({})}`;

		await expect(
			verifyDpopProof({
				proofJwt,
				method,
				url,
				nowSeconds,
				signingAlgorithms: ["ML-DSA-65"],
			}),
		).rejects.toMatchObject({
			code: "invalid_dpop_proof",
			message: "DPoP proof jwk must not contain private key material",
		});
	});

	it("rejects a header jwk that passes shape checks but fails to import as invalid_dpop_proof", async () => {
		// `kty`/`crv` look fine and there is no private material, so it clears the
		// shape checks, but the coordinates are not a real P-256 point, so
		// `importJWK` throws. That must surface as a protocol error, not a 500.
		const proofJwt = await createProof({
			headerJwk: { kty: "EC", crv: "P-256", x: "AAAA", y: "AAAA" },
			jti: "bad-jwk-coords",
		});

		await expect(
			verifyDpopProof({ proofJwt, method, url, nowSeconds }),
		).rejects.toMatchObject({ code: "invalid_dpop_proof" });
	});

	it("requires request-aware verification for DPoP-bound access tokens", async () => {
		const { privateKey, publicKey } = await generateKeyPair("ES256", {
			extractable: true,
		});
		const publicJwk = await exportJWK(publicKey);
		const jkt = await deriveDpopJkt(publicJwk);
		mockIntrospectionResponse({
			active: true,
			iss: issuer,
			aud: url,
			scope: "read",
			cnf: { jkt },
		});

		await expect(
			verifyBearerToken(accessToken, remoteVerifyOptions()),
		).rejects.toThrow("DPoP-bound access token requires");

		const proofJwt = await createProof({
			accessToken,
			privateKey,
			publicJwk,
			iat: Math.floor(Date.now() / 1000),
			jti: "request-aware-proof",
		});
		const payload = await verifyAccessTokenRequest(
			{
				authorizationHeader: `DPoP ${accessToken}`,
				dpopProofJwt: proofJwt,
				method,
				url,
			},
			remoteVerifyOptions(),
		);

		expect(payload.cnf).toMatchObject({ jkt });
	});

	it("rejects an access token presented without the Bearer or DPoP scheme", async () => {
		await expect(
			verifyAccessTokenRequest(
				{ authorizationHeader: "raw-token-without-scheme", method, url },
				remoteVerifyOptions(),
			),
		).rejects.toThrow("authorization scheme must be Bearer or DPoP");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11348
	 */
	describe("Ed25519 (RFC 9864)", () => {
		it("accepts a DPoP proof signed with an Ed25519 key and alg Ed25519 by default", async () => {
			const { privateKey, publicKey } = await generateKeyPair("Ed25519", {
				extractable: true,
			});
			const publicJwk = await exportJWK(publicKey);
			const proofJwt = await createProof({
				alg: "Ed25519",
				privateKey,
				publicJwk,
			});

			const proof = await verifyDpopProof({
				proofJwt,
				method,
				url,
				nowSeconds,
			});

			expect(proof.jkt).toBe(await deriveDpopJkt(publicJwk));
		});

		it("accepts both EdDSA and Ed25519 when the header JWK omits alg", async () => {
			const { privateKey, publicKey } = await generateKeyPair("Ed25519", {
				extractable: true,
			});
			const publicJwk = await exportJWK(publicKey);
			const expectedJkt = await deriveDpopJkt(publicJwk);

			const edDsaProof = await createProof({
				alg: "EdDSA",
				privateKey,
				publicJwk,
				jti: "okp-eddsa",
			});
			const ed25519Proof = await createProof({
				alg: "Ed25519",
				privateKey,
				publicJwk,
				jti: "okp-ed25519",
			});

			await expect(
				verifyDpopProof({ proofJwt: edDsaProof, method, url, nowSeconds }),
			).resolves.toMatchObject({ jkt: expectedJkt });
			await expect(
				verifyDpopProof({ proofJwt: ed25519Proof, method, url, nowSeconds }),
			).resolves.toMatchObject({ jkt: expectedJkt });
		});

		it("accepts a DPoP proof when header JWK alg and header alg are both Ed25519", async () => {
			const { privateKey, publicKey } = await generateKeyPair("Ed25519", {
				extractable: true,
			});
			const publicJwk = { ...(await exportJWK(publicKey)), alg: "Ed25519" };
			const proofJwt = await createProof({
				alg: "Ed25519",
				privateKey,
				publicJwk,
			});

			const proof = await verifyDpopProof({
				proofJwt,
				method,
				url,
				nowSeconds,
			});

			expect(proof.jkt).toBe(await deriveDpopJkt(publicJwk));
		});

		it("rejects cross-name EdDSA/Ed25519 mismatch between header JWK alg and header alg", async () => {
			const { privateKey, publicKey } = await generateKeyPair("Ed25519", {
				extractable: true,
			});
			const rawJwk = await exportJWK(publicKey);

			const edDsaKeyWithEd25519Header = await createProof({
				alg: "Ed25519",
				privateKey,
				headerJwk: { ...rawJwk, alg: "EdDSA" },
				publicJwk: rawJwk,
				jti: "mismatch-eddsa-jwk",
			});
			const ed25519KeyWithEdDsaHeader = await createProof({
				alg: "EdDSA",
				privateKey,
				headerJwk: { ...rawJwk, alg: "Ed25519" },
				publicJwk: rawJwk,
				jti: "mismatch-ed25519-jwk",
			});

			await expect(
				verifyDpopProof({
					proofJwt: edDsaKeyWithEd25519Header,
					method,
					url,
					nowSeconds,
				}),
			).rejects.toMatchObject({
				code: "invalid_dpop_proof",
				message: "DPoP proof jwk alg does not match header alg",
			});
			await expect(
				verifyDpopProof({
					proofJwt: ed25519KeyWithEdDsaHeader,
					method,
					url,
					nowSeconds,
				}),
			).rejects.toMatchObject({
				code: "invalid_dpop_proof",
				message: "DPoP proof jwk alg does not match header alg",
			});
		});

		it("rejects Ed25519 when signingAlgorithms only allows EdDSA", async () => {
			const { privateKey, publicKey } = await generateKeyPair("Ed25519", {
				extractable: true,
			});
			const publicJwk = await exportJWK(publicKey);
			const proofJwt = await createProof({
				alg: "Ed25519",
				privateKey,
				publicJwk,
			});

			await expect(
				verifyDpopProof({
					proofJwt,
					method,
					url,
					nowSeconds,
					signingAlgorithms: ["EdDSA"],
				}),
			).rejects.toMatchObject({
				code: "invalid_dpop_proof",
				message: "DPoP proof uses an unsupported JWS algorithm",
			});
		});
	});
});

describe("enforceDpopBinding", () => {
	it("passes a bearer token with no DPoP binding", async () => {
		await expect(
			enforceDpopBinding({
				payload: { sub: "user" },
				authorization: { scheme: "Bearer", token: accessToken },
				proofJwt: undefined,
				method,
				url,
			}),
		).resolves.toBeUndefined();
	});

	it("rejects a non-bound token presented with the DPoP scheme", async () => {
		await expect(
			enforceDpopBinding({
				payload: { sub: "user" },
				authorization: { scheme: "DPoP", token: accessToken },
				proofJwt: undefined,
				method,
				url,
			}),
		).rejects.toMatchObject({ code: "invalid_token" });
	});

	it("rejects a DPoP-bound token presented with the bearer scheme", async () => {
		const { publicKey } = await generateKeyPair("ES256", { extractable: true });
		const jkt = await deriveDpopJkt(await exportJWK(publicKey));
		await expect(
			enforceDpopBinding({
				payload: { sub: "user", cnf: { jkt } },
				authorization: { scheme: "Bearer", token: accessToken },
				proofJwt: undefined,
				method,
				url,
			}),
		).rejects.toMatchObject({ code: "invalid_token" });
	});

	it("requires a proof header for a DPoP-bound token", async () => {
		const { publicKey } = await generateKeyPair("ES256", { extractable: true });
		const jkt = await deriveDpopJkt(await exportJWK(publicKey));
		await expect(
			enforceDpopBinding({
				payload: { sub: "user", cnf: { jkt } },
				authorization: { scheme: "DPoP", token: accessToken },
				proofJwt: undefined,
				method,
				url,
			}),
		).rejects.toMatchObject({ code: "invalid_dpop_proof" });
	});

	it("accepts a DPoP-bound token with a matching, ath-bound proof", async () => {
		const { privateKey, publicKey } = await generateKeyPair("ES256", {
			extractable: true,
		});
		const publicJwk = await exportJWK(publicKey);
		const jkt = await deriveDpopJkt(publicJwk);
		const proofJwt = await createProof({
			privateKey,
			publicJwk,
			accessToken,
			iat: Math.floor(Date.now() / 1000),
			jti: "enforce-accepts",
		});
		await expect(
			enforceDpopBinding({
				payload: { sub: "user", cnf: { jkt } },
				authorization: { scheme: "DPoP", token: accessToken },
				proofJwt,
				method,
				url,
				replayStore: createInMemoryDpopReplayStore(),
			}),
		).resolves.toBeUndefined();
	});
});

describe("createInMemoryDpopReplayStore", () => {
	const at = (seconds: number) => new Date((nowSeconds + seconds) * 1000);

	it("rejects a key until its reservation expires, then accepts it again", () => {
		const store = createInMemoryDpopReplayStore();
		const reserve = (now: number) =>
			store.reserve({ key: "replay-key", expiresAt: at(5), now: at(now) });

		expect(reserve(0)).toBe(true);
		expect(reserve(4)).toBe(false);
		// Expiry is checked on lookup, not only when expired entries are swept.
		expect(reserve(5)).toBe(true);
	});

	it("keeps unexpired reservations of other keys across a sweep", () => {
		const store = createInMemoryDpopReplayStore();
		expect(store.reserve({ key: "short", expiresAt: at(1), now: at(0) })).toBe(
			true,
		);
		expect(store.reserve({ key: "long", expiresAt: at(600), now: at(0) })).toBe(
			true,
		);

		expect(
			store.reserve({ key: "other", expiresAt: at(700), now: at(120) }),
		).toBe(true);
		expect(
			store.reserve({ key: "long", expiresAt: at(700), now: at(121) }),
		).toBe(false);
		expect(
			store.reserve({ key: "short", expiresAt: at(700), now: at(121) }),
		).toBe(true);
	});
});

describe("createDpopReplayStore", () => {
	it("delegates to reserveVerificationValue, namespaces the key, and rejects a replay", async () => {
		const seen = new Set<string>();
		const identifiers: string[] = [];
		const store = createDpopReplayStore({
			reserveVerificationValue: async ({ identifier }) => {
				identifiers.push(identifier);
				if (seen.has(identifier)) return false;
				seen.add(identifier);
				return true;
			},
		});
		const reservation = {
			key: "replay-key",
			expiresAt: new Date(Date.now() + 300_000),
			now: new Date(),
		};

		expect(await store.reserve(reservation)).toBe(true);
		expect(await store.reserve(reservation)).toBe(false);
		expect(identifiers.every((id) => id.startsWith("dpop-proof:"))).toBe(true);
	});
});

describe("createDpopReplayStore with the auth context", () => {
	const reservation = {
		key: "replay-key",
		expiresAt: new Date(nowSeconds * 1000 + 90_500),
		now: new Date(nowSeconds * 1000),
	};
	const reserveVerificationValue = vi.fn(async () => true);

	it("records proofs in secondary storage when verification values live there", async () => {
		const counts = new Map<string, number>();
		const increment = vi.fn((key: string, _ttl: number) => {
			const count = (counts.get(key) ?? 0) + 1;
			counts.set(key, count);
			return count;
		});
		const store = createDpopReplayStore({
			internalAdapter: { reserveVerificationValue },
			secondaryStorage: { increment },
			options: {},
		});

		expect(await store.reserve(reservation)).toBe(true);
		expect(await store.reserve(reservation)).toBe(false);
		expect(increment).toHaveBeenCalledWith("dpop-proof:replay-key", 91);
		expect(reserveVerificationValue).not.toHaveBeenCalled();
	});

	it("records proofs in the database when verification values are stored there", async () => {
		const increment = vi.fn(() => 1);
		const store = createDpopReplayStore({
			internalAdapter: { reserveVerificationValue },
			secondaryStorage: { increment },
			options: { verification: { storeInDatabase: true } },
		});

		expect(await store.reserve(reservation)).toBe(true);
		expect(reserveVerificationValue).toHaveBeenCalledWith({
			identifier: "dpop-proof:replay-key",
			value: "replay-key",
			expiresAt: reservation.expiresAt,
		});
		expect(increment).not.toHaveBeenCalled();
	});
});

/**
 * A proof stays acceptable through the whole second at the end of its window,
 * because `nowSeconds` is floored. Its replay reservation must outlive that
 * second in every store.
 * @see https://datatracker.ietf.org/doc/html/rfc9449#section-11.1
 */
describe("replay reservation at the end of the proof window", () => {
	const proofMaxAgeSeconds = 60;
	const setTime = (offsetMs: number) =>
		vi.setSystemTime(nowSeconds * 1000 + offsetMs);

	async function expectReplayRejectedInFinalSecond(
		replayStore: DpopReplayStore,
	) {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const proofJwt = await createProof();
			const options = {
				proofJwt,
				method,
				url,
				proofMaxAgeSeconds,
				replayStore,
			};
			setTime(500);
			await verifyDpopProof(options);
			setTime(proofMaxAgeSeconds * 1000 + 900);
			await expect(verifyDpopProof(options)).rejects.toMatchObject({
				code: "invalid_dpop_proof",
				message: "DPoP proof jti has already been used",
			});
		} finally {
			vi.useRealTimers();
		}
	}

	it("keeps the in-memory reservation", async () => {
		await expectReplayRejectedInFinalSecond(createInMemoryDpopReplayStore());
	});

	it("keeps the secondary-storage reservation", async () => {
		const expiries = new Map<string, number>();
		await expectReplayRejectedInFinalSecond(
			createDpopReplayStore({
				internalAdapter: { reserveVerificationValue: async () => true },
				secondaryStorage: {
					increment: (key, ttl) => {
						const expiry = expiries.get(key);
						if (expiry !== undefined && expiry > Date.now()) return 2;
						expiries.set(key, Date.now() + ttl * 1000);
						return 1;
					},
				},
				options: {},
			}),
		);
	});

	it("keeps the database reservation", async () => {
		// Expired verification rows can be deleted, which frees the identifier.
		const rows = new Map<string, Date>();
		await expectReplayRejectedInFinalSecond(
			createDpopReplayStore({
				reserveVerificationValue: async ({ identifier, expiresAt }) => {
					const existing = rows.get(identifier);
					if (existing && existing.getTime() > Date.now()) return false;
					rows.set(identifier, expiresAt);
					return true;
				},
			}),
		);
	});
});

describe("getConfirmationJkt", () => {
	it("returns the jkt only for an object carrying a non-empty string jkt", () => {
		expect(getConfirmationJkt({ jkt: "thumbprint" })).toBe("thumbprint");
	});

	it("returns undefined for confirmations without a usable jkt", () => {
		expect(getConfirmationJkt({ "x5t#S256": "cert-hash" })).toBeUndefined();
		expect(getConfirmationJkt({ jkt: "" })).toBeUndefined();
		expect(getConfirmationJkt({ jkt: 123 })).toBeUndefined();
		expect(getConfirmationJkt(undefined)).toBeUndefined();
		expect(getConfirmationJkt(null)).toBeUndefined();
	});

	it("returns undefined for a truthy non-object instead of throwing", () => {
		// A corrupted JSON column can deserialize to a primitive or array; the
		// `in` operator would throw a TypeError on these, so guard against it.
		expect(() => getConfirmationJkt("malformed")).not.toThrow();
		expect(getConfirmationJkt("malformed")).toBeUndefined();
		expect(getConfirmationJkt(42)).toBeUndefined();
		expect(getConfirmationJkt(["jkt"])).toBeUndefined();
	});
});
