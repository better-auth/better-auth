import type { AuthContext } from "@better-auth/core";
import { APIError } from "better-auth/api";
import {
	deriveEncryptionKey,
	parseEnvelope,
	symmetricDecrypt,
	symmetricEncrypt,
} from "better-auth/crypto";
import type { OIDCConfig, SSOOptions } from "../types";
import { safeJsonParse } from "../utils";

const CLIENT_SECRET_PURPOSE = "sso-oidc-client-secret";

/**
 * An encrypted client secret as stored inside the `oidcConfig` column. A
 * plaintext secret stays a string, so an object can never be mistaken for one.
 */
interface StoredClientSecret {
	v: 1;
	codec: "better-auth" | "custom";
	value: string;
}

type StoredOIDCConfig = Omit<OIDCConfig, "clientSecret"> & {
	clientSecret?: string | StoredClientSecret | undefined;
};

type SecretContext = Pick<AuthContext, "secretConfig" | "logger">;

export const UNREADABLE_CLIENT_SECRET = "SSO_CLIENT_SECRET_UNREADABLE";

function isStoredClientSecret(value: unknown): value is StoredClientSecret {
	if (!value || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	return (
		record.v === 1 &&
		(record.codec === "better-auth" || record.codec === "custom") &&
		typeof record.value === "string"
	);
}

/**
 * Logs why a stored secret is unreadable and throws a generic error, so the
 * response does not describe the server's key configuration.
 */
function unreadableSecret(
	context: SecretContext,
	providerId: string | undefined,
	reason: string,
	detail?: string,
): never {
	context.logger.error(
		`Failed to read the OIDC client secret of SSO provider ${providerId === undefined ? "(unknown)" : JSON.stringify(providerId)}: ${reason}${detail === undefined ? "" : ` (${detail})`}`,
	);
	throw new APIError("INTERNAL_SERVER_ERROR", {
		code: UNREADABLE_CLIENT_SECRET,
		message:
			"The stored OIDC client secret could not be read. Update the provider with a new client secret.",
	});
}

async function protectClientSecret(
	context: SecretContext,
	options: SSOOptions | undefined,
	clientSecret: string,
): Promise<string | StoredClientSecret> {
	const method = options?.storeClientSecret ?? "plain";
	if (method === "plain") {
		return clientSecret;
	}
	if (method === "encrypted") {
		return {
			v: 1,
			codec: "better-auth",
			value: await symmetricEncrypt({
				key: deriveEncryptionKey(context.secretConfig, CLIENT_SECRET_PURPOSE),
				data: clientSecret,
			}),
		};
	}
	return { v: 1, codec: "custom", value: await method.encrypt(clientSecret) };
}

async function revealClientSecret(
	context: SecretContext,
	options: SSOOptions | undefined,
	stored: unknown,
	providerId?: string,
): Promise<string | undefined> {
	if (stored === undefined || stored === null) return undefined;
	if (typeof stored === "string") return stored;
	if (!isStoredClientSecret(stored)) {
		return unreadableSecret(context, providerId, "unsupported storage format");
	}
	if (stored.codec === "better-auth") {
		try {
			return await symmetricDecrypt({
				key: deriveEncryptionKey(context.secretConfig, CLIENT_SECRET_PURPOSE),
				data: stored.value,
			});
		} catch (error) {
			return unreadableSecret(
				context,
				providerId,
				"decryption failed. Keep the Better Auth secret version it was encrypted with configured.",
				error instanceof Error ? error.message : String(error),
			);
		}
	}
	const method = options?.storeClientSecret;
	if (typeof method !== "object") {
		return unreadableSecret(
			context,
			providerId,
			"it was stored with a custom encryptor. Configure `storeClientSecret.decrypt` to read it.",
		);
	}
	try {
		return await method.decrypt(stored.value);
	} catch (error) {
		return unreadableSecret(
			context,
			providerId,
			"`storeClientSecret.decrypt` threw",
			// A custom decryptor's error can echo the ciphertext or key
			// material, so only its name is logged.
			error instanceof Error ? error.name : typeof error,
		);
	}
}

/**
 * Parses a stored `oidcConfig` value. With `decryptSecret`, the client secret
 * is decrypted; otherwise it is left out, so callers that only build an
 * authorization URL or compare provider references never call a custom
 * `decrypt` function.
 */
export async function readOIDCConfig(
	context: SecretContext,
	options: SSOOptions | undefined,
	stored: string | StoredOIDCConfig | OIDCConfig | null | undefined,
	{
		decryptSecret,
		providerId,
	}: { decryptSecret: boolean; providerId?: string | undefined },
): Promise<OIDCConfig | null> {
	const config = safeJsonParse<StoredOIDCConfig>(stored);
	if (!config) return null;
	const { clientSecret, ...rest } = config;
	if (!decryptSecret) return rest;
	const revealed = await revealClientSecret(
		context,
		options,
		clientSecret,
		providerId,
	);
	return revealed === undefined ? rest : { ...rest, clientSecret: revealed };
}

/**
 * Serializes an OIDC config for the `oidcConfig` column, storing its client
 * secret as `storeClientSecret` selects.
 */
export async function serializeOIDCConfig(
	context: SecretContext,
	options: SSOOptions | undefined,
	config: OIDCConfig,
): Promise<string> {
	const { clientSecret, ...rest } = config;
	if (!clientSecret) {
		return JSON.stringify(config);
	}
	return JSON.stringify({
		...rest,
		clientSecret: await protectClientSecret(context, options, clientSecret),
	} satisfies StoredOIDCConfig);
}

/**
 * Whether a stored client secret is already in the form `storeClientSecret`
 * selects, including the current Better Auth secret version.
 */
function isStoredAsConfigured(
	context: SecretContext,
	options: SSOOptions | undefined,
	stored: unknown,
): boolean {
	const method = options?.storeClientSecret ?? "plain";
	if (typeof stored === "string") return method === "plain";
	if (!isStoredClientSecret(stored) || method === "plain") return false;
	if (typeof method === "object") return stored.codec === "custom";
	if (stored.codec !== "better-auth") return false;
	const key = context.secretConfig;
	const envelope = parseEnvelope(stored.value);
	// A single secret reads only bare ciphertext, not a versioned envelope.
	return typeof key === "string"
		? envelope === null
		: envelope?.version === key.currentVersion;
}

/**
 * Stores the client secret of a stored `oidcConfig` again as
 * `storeClientSecret` selects. Throws when the secret cannot be read or
 * stored.
 */
export async function migrateOIDCConfig(
	context: SecretContext,
	options: SSOOptions | undefined,
	stored: string | StoredOIDCConfig | null | undefined,
	providerId: string,
): Promise<
	| { status: "unchanged" }
	| { status: "invalid_config" }
	| { status: "migrated"; oidcConfig: string }
> {
	if (!stored) return { status: "unchanged" };
	let config: StoredOIDCConfig | null;
	try {
		config = safeJsonParse<StoredOIDCConfig>(stored);
	} catch {
		return { status: "invalid_config" };
	}
	if (!config || typeof config !== "object" || Array.isArray(config)) {
		return { status: "invalid_config" };
	}
	const { clientSecret, ...rest } = config;
	if (
		clientSecret === undefined ||
		clientSecret === null ||
		clientSecret === "" ||
		isStoredAsConfigured(context, options, clientSecret)
	) {
		return { status: "unchanged" };
	}
	const revealed = await revealClientSecret(
		context,
		options,
		clientSecret,
		providerId,
	);
	return {
		status: "migrated",
		oidcConfig: await serializeOIDCConfig(context, options, {
			...rest,
			clientSecret: revealed,
		}),
	};
}
