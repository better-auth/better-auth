import type { AuthContext, GenericEndpointContext } from "@better-auth/core";
import { decodeProtectedHeader } from "jose";
import { describe, expect, it } from "vitest";
import { getTestInstance } from "../../test-utils/test-instance";
import { jwt } from ".";
import { getJwksAdapter } from "./adapter";
import { signJWT } from "./sign";
import type { JWSAlgorithms, Jwk } from "./types";
import { generateExportedKeyPair } from "./utils";

/**
 * The `auth.$context` resolved type is more specific than the generic
 * `AuthContext` (the plugin set is concrete), so passing it to functions
 * typed against the generic version trips TS up. Tests don't care; this
 * shim lets test scaffolding stay readable while the production helpers
 * keep their precise types.
 */
type AuthContextShim = AuthContext;
const asShim = (ctx: unknown): AuthContextShim => ctx as AuthContextShim;

/**
 * Helper: provisions a JWK with a specific algorithm by directly inserting
 * into the `jwks` table. Returns the inserted row's `id` so tests can
 * reference it by kid.
 */
async function provisionKey(
	ctx: AuthContextShim,
	alg: JWSAlgorithms,
): Promise<Jwk> {
	// Use the production keypair generator so each test key has a real
	// public/private pair compatible with `importJWK`. `generateExportedKeyPair`
	// fills in sensible `crv`/`modulusLength` defaults from the alg.
	const { publicWebKey, privateWebKey } = await generateExportedKeyPair({
		jwks: { keyPairConfig: { alg } as never },
	});
	return ctx.adapter.create<Omit<Jwk, "id">, Jwk>({
		model: "jwks",
		data: {
			publicKey: JSON.stringify(publicWebKey),
			// Tests run with disablePrivateKeyEncryption so the raw JWK is fine.
			privateKey: JSON.stringify(privateWebKey),
			alg,
			createdAt: new Date(),
		},
	});
}

const jwtOptions = { jwks: { disablePrivateKeyEncryption: true } } as const;

const bootJwt = () =>
	getTestInstance({
		plugins: [jwt(jwtOptions)],
		logger: { level: "error" },
	});

/**
 * Helper: builds a minimal `GenericEndpointContext` shim suitable for
 * passing to `signJWT`. Real handlers receive a much richer object, but
 * signJWT only reads `ctx.context.{adapter, options, secretConfig}`.
 */
function makeSignCtx(authCtx: AuthContextShim): GenericEndpointContext {
	return { context: authCtx } as unknown as GenericEndpointContext;
}

describe("signJWT — signing key overrides", () => {
	it("uses the latest key when neither signingKeyId nor signingAlgorithm is set", async () => {
		const { auth } = await bootJwt();
		const ctx = asShim(await auth.$context);
		const provisioned = await provisionKey(ctx, "EdDSA");

		const token = await signJWT(makeSignCtx(ctx), {
			options: jwtOptions,
			payload: { sub: "u1", iat: Math.floor(Date.now() / 1000) },
		});
		const header = decodeProtectedHeader(token);
		expect(header.kid).toBe(provisioned.id);
		expect(header.alg).toBe("EdDSA");
	});

	it("signingKeyId routes through getKeyById and overrides latest-key selection", async () => {
		const { auth } = await bootJwt();
		const ctx = asShim(await auth.$context);
		// Create two keys in order. Latest would be the second one.
		const older = await provisionKey(ctx, "ES256");
		await new Promise((resolve) => setTimeout(resolve, 5)); // ensure distinct createdAt
		await provisionKey(ctx, "EdDSA");

		const token = await signJWT(makeSignCtx(ctx), {
			options: jwtOptions,
			payload: { sub: "u1", iat: Math.floor(Date.now() / 1000) },
			signingKeyId: older.id,
		});
		const header = decodeProtectedHeader(token);
		expect(header.kid).toBe(older.id);
		expect(header.alg).toBe("ES256");
	});

	it("signingAlgorithm picks the most recent key with that alg", async () => {
		const { auth } = await bootJwt();
		const ctx = asShim(await auth.$context);
		await provisionKey(ctx, "EdDSA");
		await new Promise((resolve) => setTimeout(resolve, 5));
		const newerEdDsa = await provisionKey(ctx, "EdDSA");
		await new Promise((resolve) => setTimeout(resolve, 5));
		await provisionKey(ctx, "ES256"); // newest overall — but wrong alg

		const token = await signJWT(makeSignCtx(ctx), {
			options: jwtOptions,
			payload: { sub: "u1", iat: Math.floor(Date.now() / 1000) },
			signingAlgorithm: "EdDSA",
		});
		const header = decodeProtectedHeader(token);
		expect(header.kid).toBe(newerEdDsa.id);
		expect(header.alg).toBe("EdDSA");
	});

	it("signingKeyId pointing at a missing key throws (does not silently fall back)", async () => {
		const { auth } = await bootJwt();
		const ctx = asShim(await auth.$context);
		await provisionKey(ctx, "EdDSA");

		await expect(
			signJWT(makeSignCtx(ctx), {
				options: jwtOptions,
				payload: { sub: "u1", iat: Math.floor(Date.now() / 1000) },
				signingKeyId: "nonexistent-kid",
			}),
		).rejects.toThrow(/signingKeyId.*not found/i);
	});

	it("signingAlgorithm with no matching key throws (does not auto-mint)", async () => {
		const { auth } = await bootJwt();
		const ctx = asShim(await auth.$context);
		await provisionKey(ctx, "EdDSA");

		await expect(
			signJWT(makeSignCtx(ctx), {
				options: jwtOptions,
				payload: { sub: "u1", iat: Math.floor(Date.now() / 1000) },
				signingAlgorithm: "ES256",
			}),
		).rejects.toThrow(/no key with alg "ES256"/i);
	});

	it("signingKeyId + mismatched signingAlgorithm throws to surface the conflict", async () => {
		const { auth } = await bootJwt();
		const ctx = asShim(await auth.$context);
		const ed = await provisionKey(ctx, "EdDSA");

		await expect(
			signJWT(makeSignCtx(ctx), {
				options: jwtOptions,
				payload: { sub: "u1", iat: Math.floor(Date.now() / 1000) },
				signingKeyId: ed.id,
				signingAlgorithm: "ES256",
			}),
		).rejects.toThrow(/alg "EdDSA".*signingAlgorithm.*"ES256"/);
	});

	it("signingKeyId + matching signingAlgorithm succeeds", async () => {
		const { auth } = await bootJwt();
		const ctx = asShim(await auth.$context);
		const ed = await provisionKey(ctx, "EdDSA");

		const token = await signJWT(makeSignCtx(ctx), {
			options: jwtOptions,
			payload: { sub: "u1", iat: Math.floor(Date.now() / 1000) },
			signingKeyId: ed.id,
			signingAlgorithm: "EdDSA",
		});
		const header = decodeProtectedHeader(token);
		expect(header.kid).toBe(ed.id);
	});
});

describe("JWKS adapter helpers", () => {
	it("getKeyById finds a provisioned key", async () => {
		const { auth } = await bootJwt();
		const ctx = asShim(await auth.$context);
		const k = await provisionKey(ctx, "EdDSA");

		const adapter = getJwksAdapter(ctx.adapter);
		const found = await adapter.getKeyById(makeSignCtx(ctx), k.id);
		expect(found?.id).toBe(k.id);
	});

	it("getKeyById returns undefined for an unknown id", async () => {
		const { auth } = await bootJwt();
		const ctx = asShim(await auth.$context);
		await provisionKey(ctx, "EdDSA");

		const adapter = getJwksAdapter(ctx.adapter);
		const found = await adapter.getKeyById(makeSignCtx(ctx), "no-such-kid");
		expect(found).toBeUndefined();
	});

	it("getLatestKeyByAlg returns the most recent key matching the algorithm", async () => {
		const { auth } = await bootJwt();
		const ctx = asShim(await auth.$context);
		await provisionKey(ctx, "EdDSA");
		await new Promise((resolve) => setTimeout(resolve, 5));
		const newerEd = await provisionKey(ctx, "EdDSA");
		await new Promise((resolve) => setTimeout(resolve, 5));
		await provisionKey(ctx, "ES256");

		const adapter = getJwksAdapter(ctx.adapter);
		const found = await adapter.getLatestKeyByAlg(makeSignCtx(ctx), "EdDSA");
		expect(found?.id).toBe(newerEd.id);
	});

	it("getLatestKeyByAlg returns undefined when no matching key exists", async () => {
		const { auth } = await bootJwt();
		const ctx = asShim(await auth.$context);
		await provisionKey(ctx, "EdDSA");

		const adapter = getJwksAdapter(ctx.adapter);
		const found = await adapter.getLatestKeyByAlg(makeSignCtx(ctx), "ES256");
		expect(found).toBeUndefined();
	});
});

describe("signJWT — unpinned tokens stay on the primary algorithm", () => {
	const options = {
		jwks: {
			disablePrivateKeyEncryption: true,
			keyPairConfig: { alg: "RS256" },
			keyPairConfigs: [{ alg: "EdDSA" }],
		},
	} as const;

	it("mints the primary key instead of reusing a key minted for a pinned algorithm", async () => {
		const { auth } = await getTestInstance({
			plugins: [jwt(options)],
			logger: { level: "error" },
		});
		const ctx = asShim(await auth.$context);
		const payload = { sub: "u1", iat: Math.floor(Date.now() / 1000) };

		const pinned = await signJWT(makeSignCtx(ctx), {
			options,
			payload,
			signingAlgorithm: "EdDSA",
		});
		expect(decodeProtectedHeader(pinned).alg).toBe("EdDSA");

		const unpinned = await signJWT(makeSignCtx(ctx), { options, payload });
		expect(decodeProtectedHeader(unpinned).alg).toBe("RS256");

		const again = await signJWT(makeSignCtx(ctx), { options, payload });
		expect(decodeProtectedHeader(again).kid).toBe(
			decodeProtectedHeader(unpinned).kid,
		);
		const keys = await ctx.adapter.findMany<Jwk>({ model: "jwks" });
		expect(keys.map((k) => k.alg).sort()).toEqual(["EdDSA", "RS256"]);
	});

	it("keeps signing with a custom keyring's newest key when it has no primary-algorithm key", async () => {
		const { publicWebKey, privateWebKey } = await generateExportedKeyPair({
			jwks: { keyPairConfig: { alg: "EdDSA" } },
		});
		const keyring: Jwk[] = [
			{
				id: "keyring-eddsa",
				publicKey: JSON.stringify(publicWebKey),
				privateKey: JSON.stringify(privateWebKey),
				alg: "EdDSA",
				createdAt: new Date(),
			},
		];
		const keyringOptions = {
			...options,
			adapter: { getJwks: async () => keyring },
		};
		const { auth } = await getTestInstance({
			plugins: [jwt(keyringOptions)],
			logger: { level: "error" },
		});
		const ctx = asShim(await auth.$context);
		const payload = { sub: "u1", iat: Math.floor(Date.now() / 1000) };

		const first = await signJWT(makeSignCtx(ctx), {
			options: keyringOptions,
			payload,
		});
		const second = await signJWT(makeSignCtx(ctx), {
			options: keyringOptions,
			payload,
		});
		expect(decodeProtectedHeader(first)).toMatchObject({
			alg: "EdDSA",
			kid: "keyring-eddsa",
		});
		expect(decodeProtectedHeader(second).kid).toBe("keyring-eddsa");
		expect(await ctx.adapter.findMany<Jwk>({ model: "jwks" })).toEqual([]);
	});

	/**
	 * @see https://openid.net/specs/openid-connect-discovery-1_0.html#ProviderMetadata
	 */
	it("mints a key for keyPairConfig.alg instead of reusing a stored key of another algorithm", async () => {
		const { auth } = await getTestInstance({
			plugins: [jwt(options)],
			logger: { level: "error" },
		});
		const ctx = asShim(await auth.$context);
		const previous = await provisionKey(ctx, "ES256");

		const tokenBefore = await signJWT(makeSignCtx(ctx), {
			options: {
				jwks: {
					disablePrivateKeyEncryption: true,
					keyPairConfig: { alg: "ES256" },
				},
			},
			payload: { sub: "u-before", iat: Math.floor(Date.now() / 1000) },
		});
		expect(decodeProtectedHeader(tokenBefore)).toMatchObject({
			alg: "ES256",
			kid: previous.id,
		});

		const token = await signJWT(makeSignCtx(ctx), {
			options,
			payload: { sub: "u1", iat: Math.floor(Date.now() / 1000) },
		});
		const header = decodeProtectedHeader(token);
		expect(header.alg).toBe("RS256");
		expect(header.kid).not.toBe(previous.id);

		const jwks = await auth.api.getJwks();
		expect(jwks.keys).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ kid: previous.id, alg: "ES256" }),
				expect.objectContaining({ kid: header.kid, alg: "RS256" }),
			]),
		);
		await expect(
			auth.api.verifyJWT({ body: { token: tokenBefore } }),
		).resolves.toMatchObject({ payload: { sub: "u-before" } });
		await expect(
			auth.api.verifyJWT({ body: { token } }),
		).resolves.toMatchObject({ payload: { sub: "u1" } });
	});

	/**
	 * @see https://openid.net/specs/openid-connect-discovery-1_0.html#ProviderMetadata
	 */
	it("verifies both tokens when two concurrent first signs run after switching keyPairConfig.alg", async () => {
		const es256Options = {
			jwks: {
				disablePrivateKeyEncryption: true,
				keyPairConfig: { alg: "ES256" },
			},
		} as const;
		const { auth } = await getTestInstance({
			plugins: [jwt(es256Options)],
			logger: { level: "error" },
		});
		const ctx = asShim(await auth.$context);
		const previous = await provisionKey(ctx, "EdDSA");
		const payload = { sub: "u-concurrent", iat: Math.floor(Date.now() / 1000) };

		const [firstToken, secondToken] = await Promise.all([
			signJWT(makeSignCtx(ctx), { options: es256Options, payload }),
			signJWT(makeSignCtx(ctx), { options: es256Options, payload }),
		]);

		const firstHeader = decodeProtectedHeader(firstToken);
		const secondHeader = decodeProtectedHeader(secondToken);
		expect(firstHeader.alg).toBe("ES256");
		expect(secondHeader.alg).toBe("ES256");
		expect(firstHeader.kid).not.toBe(previous.id);
		expect(secondHeader.kid).not.toBe(previous.id);

		await expect(
			auth.api.verifyJWT({ body: { token: firstToken } }),
		).resolves.toMatchObject({ payload: { sub: "u-concurrent" } });
		await expect(
			auth.api.verifyJWT({ body: { token: secondToken } }),
		).resolves.toMatchObject({ payload: { sub: "u-concurrent" } });
	});
});
