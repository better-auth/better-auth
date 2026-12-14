import type { AuthContext, LiteralString } from "@better-auth/core";
import { parseEnvelope, symmetricDecrypt, symmetricEncrypt } from "../crypto";

// XChaCha20-Poly1305: 24-byte nonce + >=1-byte non-empty UTF-8 token + 16-byte tag = >=41 bytes (82 lowercase hex chars).
const MIN_ENCRYPTED_TOKEN_HEX_LENGTH = 82;
const LOWERCASE_HEX_RE = /^[0-9a-f]+$/;

function isEncryptedHexPayload(value: string): boolean {
	return (
		value.length >= MIN_ENCRYPTED_TOKEN_HEX_LENGTH &&
		value.length % 2 === 0 &&
		LOWERCASE_HEX_RE.test(value)
	);
}

/**
 * Checks whether a stored OAuth token matches Better Auth's XChaCha20-Poly1305
 * ciphertext format (`$ba$<version>$<hex>` or legacy bare lowercase hex >= 41 bytes),
 * so pre-encryption plaintext tokens remain readable until replaced on write.
 */
function isLikelyEncrypted(token: string): boolean {
	if (token.startsWith("$ba$")) {
		const envelope = parseEnvelope(token);
		return envelope !== null && isEncryptedHexPayload(envelope.ciphertext);
	}
	return isEncryptedHexPayload(token);
}

export function decryptOAuthToken(token: string, ctx: AuthContext) {
	if (!token) return token;
	if (ctx.options.account?.encryptOAuthTokens) {
		if (!isLikelyEncrypted(token)) {
			return token;
		}
		return symmetricDecrypt({
			key: ctx.secretConfig,
			data: token,
		});
	}
	return token;
}

export function setTokenUtil(
	token: string | null | undefined,
	ctx: AuthContext,
) {
	if (ctx.options.account?.encryptOAuthTokens && token) {
		return symmetricEncrypt({
			key: ctx.secretConfig,
			data: token,
		});
	}
	return token;
}

export function getOAuthCallbackPath(provider: {
	id: LiteralString;
	callbackPath?: string | undefined;
}) {
	if (!provider.callbackPath) {
		return `/callback/${provider.id}`;
	}
	return provider.callbackPath.startsWith("/")
		? provider.callbackPath
		: `/${provider.callbackPath}`;
}
