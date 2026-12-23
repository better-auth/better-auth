import { encodeBasicCredentials } from "./basic-credentials";
import type {
	ClientAssertionGetter,
	ClientAssertionGrantType,
} from "./client-assertion";
import { resolveClientAssertionParams } from "./client-assertion";
import { getPrimaryClientId } from "./utils";

export type TokenEndpointAuth =
	| {
			method: "none";
	  }
	| {
			method: "client_secret_basic";
	  }
	| {
			method: "client_secret_post";
	  }
	| {
			method: "private_key_jwt";
			getClientAssertion: ClientAssertionGetter;
	  }
	| {
			method: "custom";
			/**
			 * Customize the token request after standard grant parameters are set.
			 */
			customizeRequest: TokenEndpointRequestHook;
	  };

export type TokenEndpointAuthMethod = TokenEndpointAuth["method"];

export type TokenEndpointSecretAuthentication = "basic" | "post";

/**
 * The endpoint a client-authenticated request goes to: the token endpoint, or
 * the pushed authorization request endpoint (RFC 9126) or revocation endpoint
 * (RFC 7009), which authenticate the client the same way.
 */
export type TokenEndpointType =
	| "token"
	| "pushed_authorization_request"
	| "revocation";

/**
 * Mutable token request state passed to a custom authentication strategy.
 */
export interface TokenEndpointRequestContext {
	body: URLSearchParams;
	headers: Record<string, string>;
	options: TokenEndpointClientOptions;
	tokenEndpoint: string;
	grantType: ClientAssertionGrantType;
	/**
	 * Which endpoint this request goes to. For a pushed authorization or
	 * revocation request, `tokenEndpoint` holds the token endpoint URL, or the
	 * URL of the endpoint itself when the caller passes no token endpoint.
	 */
	endpointType: TokenEndpointType;
	/**
	 * The authorization server's issuer identifier, when the caller knows it,
	 * for example from discovery.
	 */
	issuer?: string | undefined;
}

/**
 * Applies provider-specific authentication to a token request.
 */
export type TokenEndpointRequestHook = (
	context: TokenEndpointRequestContext,
) => void | Promise<void>;

export interface TokenEndpointClientOptions {
	clientId?: string | string[] | undefined;
	clientSecret?: string | undefined;
}

/**
 * Copies caller headers onto a token request with lowercase names.
 *
 * Client authentication owns `authorization`, so a caller value is rejected
 * instead of being sent alongside, or silently replaced by, the configured method.
 */
export function setCallerTokenRequestHeaders(
	target: Record<string, string>,
	headers: Record<string, string> | undefined,
) {
	for (const [key, value] of Object.entries(headers ?? {})) {
		const name = key.toLowerCase();
		if (name === "authorization") {
			throw new Error(
				'Token request headers cannot set "Authorization". Use tokenEndpointAuth: { method: "custom", customizeRequest } to send a provider-specific Authorization header.',
			);
		}
		target[name] = value;
	}
}

export interface ApplyTokenEndpointAuthInput
	extends Omit<TokenEndpointRequestContext, "endpointType"> {
	/** @default "token" */
	endpointType?: TokenEndpointType | undefined;
	tokenEndpointAuth?: TokenEndpointAuth | undefined;
	authentication?: TokenEndpointSecretAuthentication | undefined;
}

function getDefaultTokenEndpointAuth(
	options: TokenEndpointClientOptions,
	authentication?: TokenEndpointSecretAuthentication,
): TokenEndpointAuth {
	if (authentication === "basic") {
		return { method: "client_secret_basic" };
	}
	if (options.clientSecret) {
		return { method: "client_secret_post" };
	}
	return { method: "none" };
}

function assertNoClientSecret(
	method: "none" | "private_key_jwt",
	options: TokenEndpointClientOptions,
	body: URLSearchParams,
) {
	if (options.clientSecret || body.has("client_secret")) {
		throw new Error(
			`${method} token endpoint authentication cannot be combined with clientSecret`,
		);
	}
}

function setClientId(body: URLSearchParams, clientId: string | undefined) {
	if (clientId) {
		body.set("client_id", clientId);
	}
}

function assertClientSecretConfigured(
	method: "client_secret_basic" | "client_secret_post",
	options: TokenEndpointClientOptions,
): asserts options is TokenEndpointClientOptions & { clientSecret: string } {
	if (!options.clientSecret) {
		throw new Error(
			`${method} token endpoint authentication requires clientSecret`,
		);
	}
}

function assertClientIdConfigured(
	method: TokenEndpointAuthMethod,
	clientId: string | undefined,
): asserts clientId is string {
	if (!clientId) {
		throw new Error(
			`${method} token endpoint authentication requires clientId`,
		);
	}
}

function setClientSecretPostAuth({
	body,
	options,
	clientId,
	requireClientSecret,
}: {
	body: URLSearchParams;
	options: TokenEndpointClientOptions;
	clientId: string | undefined;
	requireClientSecret?: boolean | undefined;
}) {
	if (requireClientSecret) {
		assertClientSecretConfigured("client_secret_post", options);
	}
	if (options.clientSecret) {
		assertClientIdConfigured("client_secret_post", clientId);
		setClientId(body, clientId);
		body.set("client_secret", options.clientSecret);
	}
}

function setClientSecretBasicAuth({
	headers,
	options,
	clientId,
	body,
}: {
	headers: Record<string, string>;
	options: TokenEndpointClientOptions;
	clientId: string | undefined;
	body: URLSearchParams;
}) {
	if (body.has("client_secret")) {
		throw new Error(
			"client_secret_basic token endpoint authentication cannot be combined with client_secret body parameters",
		);
	}
	assertClientSecretConfigured("client_secret_basic", options);
	assertClientIdConfigured("client_secret_basic", clientId);
	headers.authorization = encodeBasicCredentials(
		clientId,
		options.clientSecret,
	);
}

function assertCompleteManualClientAssertion(body: URLSearchParams) {
	if (body.has("client_assertion") !== body.has("client_assertion_type")) {
		throw new Error(
			"client_assertion and client_assertion_type must both be provided",
		);
	}
}

/**
 * Lets a custom hook read and write header names in any casing. Every access
 * lands on the lowercase name the request builders use, so the hook's last
 * write replaces a caller header instead of being sent next to it.
 */
function caseInsensitiveHeaders(headers: Record<string, string>) {
	const lower = (key: string | symbol) =>
		typeof key === "string" ? key.toLowerCase() : key;
	// Reads fall back to the original key, so inherited methods such as hasOwnProperty still resolve.
	const existing = (key: string | symbol) =>
		Object.prototype.hasOwnProperty.call(headers, lower(key))
			? lower(key)
			: key;
	return new Proxy(headers, {
		get: (target, key) => Reflect.get(target, existing(key)),
		set: (target, key, value) => Reflect.set(target, lower(key), value),
		has: (target, key) => Reflect.has(target, existing(key)),
		deleteProperty: (target, key) => Reflect.deleteProperty(target, lower(key)),
		getOwnPropertyDescriptor: (target, key) =>
			Reflect.getOwnPropertyDescriptor(target, existing(key)),
	});
}

export async function applyTokenEndpointAuth({
	body,
	headers,
	options,
	tokenEndpoint,
	grantType,
	endpointType = "token",
	issuer,
	tokenEndpointAuth,
	authentication,
}: ApplyTokenEndpointAuthInput) {
	assertCompleteManualClientAssertion(body);

	const clientId = getPrimaryClientId(options.clientId);
	if (body.has("client_assertion")) {
		if (tokenEndpointAuth) {
			throw new Error(
				"client_assertion body parameters cannot be combined with tokenEndpointAuth",
			);
		}
		assertNoClientSecret("private_key_jwt", options, body);
		setClientId(body, clientId);
		return;
	}

	const auth =
		tokenEndpointAuth ?? getDefaultTokenEndpointAuth(options, authentication);

	if (auth.method === "custom") {
		await auth.customizeRequest({
			body,
			headers: caseInsensitiveHeaders(headers),
			options,
			tokenEndpoint,
			grantType,
			endpointType,
			issuer,
		});
		assertCompleteManualClientAssertion(body);
		return;
	}

	if (auth.method === "private_key_jwt") {
		assertNoClientSecret(auth.method, options, body);
		assertClientIdConfigured(auth.method, clientId);
		if (!tokenEndpoint) {
			throw new Error(
				"private_key_jwt token endpoint authentication requires tokenEndpoint",
			);
		}
		const assertionParams = await resolveClientAssertionParams({
			getClientAssertion: auth.getClientAssertion,
			context: {
				clientId,
				tokenEndpoint,
				grantType,
				...(issuer ? { issuer } : {}),
			},
		});
		setClientId(body, clientId);
		for (const [key, value] of Object.entries(assertionParams)) {
			body.set(key, value);
		}
		return;
	}

	if (auth.method === "none") {
		assertNoClientSecret(auth.method, options, body);
		if (grantType === "client_credentials") {
			throw new Error(
				"none token endpoint authentication cannot be used with client_credentials grant",
			);
		}
		assertClientIdConfigured(auth.method, clientId);
		setClientId(body, clientId);
		return;
	}

	if (auth.method === "client_secret_basic") {
		setClientSecretBasicAuth({ headers, options, clientId, body });
		return;
	}

	setClientSecretPostAuth({
		body,
		options,
		clientId,
		requireClientSecret: tokenEndpointAuth?.method === "client_secret_post",
	});
}
