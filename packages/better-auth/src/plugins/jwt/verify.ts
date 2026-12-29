import type { GenericEndpointContext } from "@better-auth/core";
import { getCurrentAuthEndpointContext } from "@better-auth/core/context";
import { base64 } from "@better-auth/utils/base64";
import type { JWTPayload } from "jose";
import { importJWK, jwtVerify } from "jose";
import { getJwksAdapter, getKeyAlg, isKeyWithinGracePeriod } from "./adapter";
import type { JwtOptions } from "./types";

/**
 * Verify a JWT token using the JWKS public keys
 * Returns the payload if valid, null otherwise
 */
export async function verifyJWT<T extends JWTPayload = JWTPayload>(
	token: string,
	options?: JwtOptions,
): Promise<(T & Required<Pick<JWTPayload, "sub" | "aud">>) | null> {
	const ctx = getCurrentAuthEndpointContext();
	try {
		const parts = token.split(".");
		if (parts.length !== 3) {
			return null;
		}

		const headerStr = new TextDecoder().decode(base64.decode(parts[0]!));
		const header = JSON.parse(headerStr);
		const kid = header.kid;

		if (!kid) {
			ctx.context.logger.debug("JWT missing kid in header");
			return null;
		}

		// Get all JWKS keys
		const adapter = getJwksAdapter(ctx.context.adapter, options);
		const keys = await adapter.getAllKeys(ctx as GenericEndpointContext);

		if (!keys || keys.length === 0) {
			ctx.context.logger.debug("No JWKS keys available");
			return null;
		}

		const key = keys.find((k) => k.id === kid);
		if (!key) {
			ctx.context.logger.debug(`No JWKS key found for kid: ${kid}`);
			return null;
		}

		if (!isKeyWithinGracePeriod(key, options)) {
			ctx.context.logger.debug(
				`JWKS key expired past grace period for kid: ${kid}`,
			);
			return null;
		}

		const publicKey = JSON.parse(key.publicKey);
		const alg = getKeyAlg(key, options);
		const cryptoKey = await importJWK(publicKey, alg);

		const baseURLOrigin =
			typeof ctx.context.options.baseURL === "string"
				? ctx.context.options.baseURL
				: undefined;
		const issuer = options?.jwt?.issuer ?? baseURLOrigin;
		const audience = options?.jwt?.audience ?? baseURLOrigin;
		if (!issuer || !audience) {
			ctx.context.logger.warn(
				"[better-auth] The JWT plugin is verifying a JWT without checking its issuer or audience because no base URL was resolved for this call. Set `baseURL`, or `jwt.issuer` and `jwt.audience` in the JWT plugin options.",
			);
		}
		const { payload } = await jwtVerify(token, cryptoKey, {
			issuer,
			audience,
			algorithms: [alg],
		});

		if (!payload.sub || !payload.aud) {
			return null;
		}

		return payload as T & Required<Pick<JWTPayload, "sub" | "aud">>;
	} catch (error) {
		ctx.context.logger.debug("JWT verification failed", error);
		return null;
	}
}
