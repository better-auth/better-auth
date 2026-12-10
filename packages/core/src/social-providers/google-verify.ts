import type { JWTPayload } from "jose";
import { decodeProtectedHeader } from "jose";
import type { JwksCache } from "../oauth2/jwks";
import { createJwksCache, remoteJwks } from "../oauth2/jwks";
import { verifyIdToken } from "../oauth2/verify-id-token";

export const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
export const GOOGLE_ID_TOKEN_MAX_AGE = "1h";
export const GOOGLE_ID_TOKEN_ALGORITHM = "RS256";
export type GoogleIdTokenAlgorithm = typeof GOOGLE_ID_TOKEN_ALGORITHM;
export const GOOGLE_ID_TOKEN_ALGORITHMS: GoogleIdTokenAlgorithm[] = [
	GOOGLE_ID_TOKEN_ALGORITHM,
];

function isGoogleIdTokenAlgorithm(
	algorithm: unknown,
): algorithm is GoogleIdTokenAlgorithm {
	return GOOGLE_ID_TOKEN_ALGORITHMS.includes(
		algorithm as GoogleIdTokenAlgorithm,
	);
}

/**
 * Internal Google ID token verifier accepting an optional caller-owned
 * {@link JwksCache}. When omitted, a single-use cache is created so bare calls
 * do not retain process-global state.
 *
 * @internal
 */
export async function verifyGoogleIdTokenWithCache(options: {
	token: string;
	audience: string | string[];
	nonce?: string | undefined;
	jwksEndpoint?: string | undefined;
	jwksCache?: JwksCache | undefined;
}): Promise<JWTPayload | null> {
	try {
		const { alg } = decodeProtectedHeader(options.token);
		if (!isGoogleIdTokenAlgorithm(alg)) return null;

		const jwks = remoteJwks(
			options.jwksCache ?? createJwksCache({ maxEntries: 1 }),
			{ url: options.jwksEndpoint ?? GOOGLE_JWKS_URL },
		);
		const { payload } = await verifyIdToken(
			options.token,
			{
				jwks,
				issuer: ["https://accounts.google.com", "accounts.google.com"],
				audience: options.audience,
				algorithms: GOOGLE_ID_TOKEN_ALGORITHMS,
				maxTokenAge: GOOGLE_ID_TOKEN_MAX_AGE,
			},
			options.nonce,
		);
		return payload;
	} catch {
		return null;
	}
}
