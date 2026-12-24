import { decodeBasicCredentials } from "@better-auth/core/oauth2";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import {
	discoverXaaMetadata,
	exchangeForIdJag,
	exchangeIdJagForAccessToken,
} from "./client";
import {
	XAA_ID_JAG_GRANT_PROFILE,
	XAA_ID_JAG_JWT_TYP,
	XAA_ID_JAG_TOKEN_TYPE,
	XAA_JWT_BEARER_GRANT_TYPE,
	XAA_JWT_DPOP_GRANT_TYPE,
	XAA_TOKEN_EXCHANGE_GRANT_TYPE,
} from "./constants";

import type { XaaFetch } from "./types";

describe("XAA client helpers", () => {
	it("discovers IdP and Resource AS capabilities and enforces issuer match (§9.5)", async () => {
		const idpIssuer = "https://idp.example.com";
		const mockFetch: XaaFetch = async (input) => {
			const url = String(input);
			if (url === `${idpIssuer}/.well-known/oauth-authorization-server`) {
				return new Response(
					JSON.stringify({
						issuer: idpIssuer,
						token_endpoint: `${idpIssuer}/oauth2/token`,
						jwks_uri: `${idpIssuer}/jwks`,
						grant_types_supported: [
							"authorization_code",
							XAA_TOKEN_EXCHANGE_GRANT_TYPE,
							XAA_JWT_BEARER_GRANT_TYPE,
							XAA_JWT_DPOP_GRANT_TYPE,
						],
						identity_chaining_requested_token_types_supported: [
							XAA_ID_JAG_TOKEN_TYPE,
						],
						authorization_grant_profiles_supported: [XAA_ID_JAG_GRANT_PROFILE],
						id_jag_signing_alg_values_supported: ["RS256", "ES256"],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response("Not Found", { status: 404 });
		};

		const meta = await discoverXaaMetadata({
			issuer: idpIssuer,
			fetch: mockFetch,
		});
		expect(meta.issuer).toBe(idpIssuer);
		expect(meta.tokenEndpoint).toBe(`${idpIssuer}/oauth2/token`);
		expect(meta.supportsIdJagIssuance).toBe(true);
		expect(meta.supportsIdJagConsumption).toBe(true);
		expect(meta.supportsDpopGrant).toBe(true);
		expect(meta.idJagSigningAlgorithms).toEqual(["RS256", "ES256"]);

		// Spoofed metadata declaring a different issuer MUST be rejected (§9.5).
		const spoofedFetch: XaaFetch = async () =>
			new Response(
				JSON.stringify({
					issuer: "https://victim.example.com",
					token_endpoint: "https://attacker.example.com/token",
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);

		await expect(
			discoverXaaMetadata({
				issuer: "https://attacker.example.com",
				fetch: spoofedFetch,
			}),
		).rejects.toThrow(/issuer mismatch/i);
	});

	it("detects silent DPoP downgrade in exchangeForIdJag (§9.11.1.1)", async () => {
		const { privateKey } = await generateKeyPair("RS256");
		const unboundIdJag = await new SignJWT({
			iss: "https://idp.example.com",
			sub: "user-1",
			aud: "https://chat.example.com",
			client_id: "wiki-client",
			jti: "jti-1",
		})
			.setProtectedHeader({ alg: "RS256", typ: XAA_ID_JAG_JWT_TYP })
			.setIssuedAt()
			.setExpirationTime("5m")
			.sign(privateKey);

		const mockFetch: XaaFetch = async () =>
			new Response(
				JSON.stringify({
					issued_token_type: XAA_ID_JAG_TOKEN_TYPE,
					access_token: unboundIdJag,
					token_type: "N_A",
					expires_in: 300,
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);

		await expect(
			exchangeForIdJag({
				tokenEndpoint: "https://idp.example.com/oauth2/token",
				audience: "https://chat.example.com",
				subjectToken: "id-token-value",
				clientAuth: {
					method: "client_secret_basic",
					clientId: "wiki-client",
					clientSecret: "secret",
				},
				dpopProof: "proof-jwt",
				expectedDpopJkt: "expected-thumbprint",
				fetch: mockFetch,
			}),
		).rejects.toThrow(/DPoP key thumbprint/i);
	});

	it("selects jwt-dpop grant when exchanging a DPoP-bound ID-JAG with a DPoP proof", async () => {
		const { privateKey, publicKey } = await generateKeyPair("ES256");
		void (await exportJWK(publicKey));
		const boundIdJag = await new SignJWT({
			iss: "https://idp.example.com",
			sub: "user-1",
			aud: "https://chat.example.com",
			client_id: "wiki-client",
			jti: "jti-2",
			cnf: { jkt: "abc123thumbprint" },
		})
			.setProtectedHeader({ alg: "ES256", typ: XAA_ID_JAG_JWT_TYP })
			.setIssuedAt()
			.setExpirationTime("5m")
			.sign(privateKey);

		let capturedBody = "";
		let capturedDpop = "";
		const mockFetch: XaaFetch = async (_input, init) => {
			capturedBody = String(init?.body ?? "");
			capturedDpop =
				(init?.headers as Record<string, string> | undefined)?.DPoP ?? "";
			return new Response(
				JSON.stringify({
					access_token: "dpop-access-token",
					token_type: "DPoP",
					expires_in: 3600,
					scope: "chat.read",
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		};

		const result = await exchangeIdJagForAccessToken({
			tokenEndpoint: "https://chat.example.com/oauth2/token",
			idJag: boundIdJag,
			dpopProof: "dpop-proof-token",
			clientAuth: { method: "none" },
			fetch: mockFetch,
		});

		const form = new URLSearchParams(capturedBody);
		expect(form.get("grant_type")).toBe(XAA_JWT_DPOP_GRANT_TYPE);
		expect(form.get("assertion")).toBe(boundIdJag);
		expect(capturedDpop).toBe("dpop-proof-token");
		expect(result.tokenType).toBe("DPoP");
		expect(result.accessToken).toBe("dpop-access-token");
	});

	it("form-URL-encodes client_secret_basic credentials containing '+' and reserved characters", async () => {
		let capturedAuthorization = "";
		const mockFetch: XaaFetch = async (_input, init) => {
			capturedAuthorization =
				(init?.headers as Record<string, string> | undefined)?.Authorization ??
				"";
			return new Response(
				JSON.stringify({
					access_token: "token",
					token_type: "Bearer",
					expires_in: 300,
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		};

		await exchangeIdJagForAccessToken({
			tokenEndpoint: "https://chat.example.com/oauth2/token",
			idJag: "dummy-id-jag",
			clientAuth: {
				method: "client_secret_basic",
				clientId: "client+id!1",
				clientSecret: "sec+ret:with spaces&chars",
			},
			fetch: mockFetch,
		});

		const decoded = decodeBasicCredentials(capturedAuthorization);
		expect(decoded).toEqual({
			clientId: "client+id!1",
			clientSecret: "sec+ret:with spaces&chars",
		});
	});
});
