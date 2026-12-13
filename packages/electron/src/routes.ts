import type { GenericEndpointContext } from "@better-auth/core";
import { runWithRequestState } from "@better-auth/core/context";
import { APIError, BASE_ERROR_CODES } from "@better-auth/core/error";
import { isAPIError } from "@better-auth/core/utils/is-api-error";
import { safeJSONParse } from "@better-auth/core/utils/json";
import { createHash } from "@better-auth/utils/hash";
import {
	createAuthEndpoint,
	dispatchAuthEndpoint,
	onRequestRateLimit,
	sensitiveSessionMiddleware,
	signInSocial,
} from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import type { User } from "better-auth/db";
import { parseUserOutput } from "better-auth/db";
import { generateCodeChallenge } from "better-auth/oauth2";
import * as z from "zod";
import { ELECTRON_ERROR_CODES } from "./error-codes";
import type { ElectronOptions } from "./types";

type ElectronVerificationValue = {
	userId: string;
	sourceSessionTokenHash: string;
	codeChallenge: string;
	state: string;
};

/**
 * Verification rows are readable by hooks and exports, so they hold a digest
 * of the session token rather than the token itself.
 */
export const hashSessionToken = (token: string) =>
	createHash("SHA-256", "base64urlnopad").digest(token);

const electronTokenBodySchema = z.object({
	token: z.string().nonempty(),
	state: z.string().nonempty(),
	code_verifier: z.string().nonempty(),
});

export const electronToken = (_opts: ElectronOptions) =>
	createAuthEndpoint(
		"/electron/token",
		{
			method: "POST",
			body: electronTokenBodySchema,
			metadata: {
				noStore: true,
				scope: "http",
				openapi: {
					description: "Exchange the electron token for a session",
					operationId: "electronToken",
					responses: {
						200: {
							description: "Returns the session token and user",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											token: {
												type: "string",
											},
											user: {
												type: "object",
												$ref: "#/components/schemas/User",
											},
										},
										required: ["token", "user"],
									},
								},
							},
						},
					},
				},
			},
		},
		async (ctx) => {
			// Consume the single-use authorization code up front so concurrent
			// exchanges of the same code cannot both mint a session: the first
			// caller receives the row, every racer gets null. consume also gates
			// expiry, so no separate expiresAt check is needed.
			const token = await ctx.context.internalAdapter.consumeVerificationValue(
				`electron:${ctx.body.token}`,
			);
			if (!token) {
				throw APIError.from("NOT_FOUND", ELECTRON_ERROR_CODES.INVALID_TOKEN);
			}

			const tokenRecord = safeJSONParse<ElectronVerificationValue>(token.value);
			if (!tokenRecord?.sourceSessionTokenHash) {
				throw APIError.from("NOT_FOUND", ELECTRON_ERROR_CODES.INVALID_TOKEN);
			}

			if (tokenRecord.state !== ctx.body.state) {
				throw APIError.from("BAD_REQUEST", ELECTRON_ERROR_CODES.STATE_MISMATCH);
			}

			if (!tokenRecord.codeChallenge) {
				throw APIError.from(
					"BAD_REQUEST",
					ELECTRON_ERROR_CODES.MISSING_CODE_CHALLENGE,
				);
			}
			// PKCE is always S256: the stored challenge is the SHA-256 digest of
			// the verifier, so a legacy or plaintext challenge fails this check.
			const codeChallenge = await generateCodeChallenge(ctx.body.code_verifier);
			if (codeChallenge !== tokenRecord.codeChallenge) {
				throw APIError.from(
					"BAD_REQUEST",
					ELECTRON_ERROR_CODES.INVALID_CODE_VERIFIER,
				);
			}
			const sessions = await ctx.context.internalAdapter.listSessions(
				tokenRecord.userId,
				{ onlyActiveSessions: true },
			);
			const now = Date.now();
			const activeSessions = sessions.filter(
				(session) => new Date(session.expiresAt).getTime() > now,
			);
			const hashedSessions = await Promise.all(
				activeSessions.map(async (session) => ({
					session,
					hash: await hashSessionToken(session.token),
				})),
			);
			const sourceSession = hashedSessions.find(
				({ hash }) => hash === tokenRecord.sourceSessionTokenHash,
			)?.session;
			if (!sourceSession) {
				throw APIError.from("NOT_FOUND", ELECTRON_ERROR_CODES.INVALID_TOKEN);
			}
			const user = await ctx.context.internalAdapter.findUserById(
				tokenRecord.userId,
			);
			if (!user) {
				throw APIError.from(
					"INTERNAL_SERVER_ERROR",
					BASE_ERROR_CODES.USER_NOT_FOUND,
				);
			}

			const createNow = Date.now();
			const sourceCreatedAt = new Date(sourceSession.createdAt);
			const sourceExpiresAt = new Date(sourceSession.expiresAt);
			if (sourceExpiresAt.getTime() <= createNow) {
				throw APIError.from("NOT_FOUND", ELECTRON_ERROR_CODES.INVALID_TOKEN);
			}
			const defaultExpiresAt = new Date(
				createNow + ctx.context.sessionConfig.expiresIn * 1000,
			);
			const expiresAt =
				sourceExpiresAt.getTime() < defaultExpiresAt.getTime()
					? sourceExpiresAt
					: defaultExpiresAt;

			// overrideAll is required for createSession to honor expiresAt; passing
			// only createdAt and expiresAt keeps generated id/token/userId intact.
			const session = await ctx.context.internalAdapter.createSession(
				user.id,
				false,
				{
					createdAt: sourceCreatedAt,
					expiresAt,
				},
				true,
			);
			if (!session) {
				throw APIError.from(
					"INTERNAL_SERVER_ERROR",
					BASE_ERROR_CODES.FAILED_TO_CREATE_SESSION,
				);
			}

			const maxAge = Math.max(
				0,
				Math.floor((new Date(session.expiresAt).getTime() - Date.now()) / 1000),
			);
			await setSessionCookie(
				ctx,
				{
					session,
					user,
				},
				false,
				{ maxAge },
			);

			return ctx.json({
				token: session.token,
				user: parseUserOutput(ctx.context.options, user) as User &
					Record<string, any>,
			});
		},
	);

const electronInitOAuthProxyQuerySchema = z.object({
	provider: z.string().nonempty(),
	state: z.string(),
	code_challenge: z.string(),
});

const ALLOWED_OAUTH_INIT_HEADERS = ["user-agent", "accept-language"] as const;

export const electronInitOAuthProxy = (opts: ElectronOptions) => {
	const signInSocialEndpoint = signInSocial();

	return createAuthEndpoint(
		"/electron/init-oauth-proxy",
		{
			method: "GET",
			query: electronInitOAuthProxyQuerySchema,
			metadata: {
				scope: "http",
				openapi: {
					description: "Initialize the OAuth proxy for the electron app",
					operationId: "electronInitOAuthProxy",
					responses: {
						200: {
							description:
								"Returns the URL to redirect to and if the redirect should be performed",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											url: {
												type: "string",
												nullable: true,
											},
											redirect: {
												type: "boolean",
											},
											user: {
												type: "object",
												$ref: "#/components/schemas/User",
											},
											token: {
												type: "string",
											},
										},
										required: ["url", "redirect"],
									},
								},
							},
						},
					},
				},
			},
		},
		async (ctx) => {
			if (ctx.context.options.disabledPaths?.includes("/sign-in/social")) {
				throw new APIError("NOT_FOUND");
			}

			const query = {
				client_id: opts.clientID || "electron",
				code_challenge: ctx.query.code_challenge,
				state: ctx.query.state,
			};
			const searchParams = new URLSearchParams(query);
			const baseURL = ctx.context.baseURL.replace(/\/+$/, "");
			const innerURL = `${baseURL}/sign-in/social?${searchParams.toString()}`;

			if (ctx.request && ctx.context.rateLimit.enabled) {
				// Enforce the canonical /sign-in/social rate-limit rule and shared
				// bucket using the inbound request's trusted client identity before
				// plugin onRequest hooks or endpoint dispatch run, without exposing
				// those headers downstream.
				const rateLimitHeaders = new Headers(ctx.request.headers);
				rateLimitHeaders.delete("content-length");
				rateLimitHeaders.delete("content-encoding");
				rateLimitHeaders.delete("transfer-encoding");
				rateLimitHeaders.set("content-type", "application/json");
				const rateLimitResponse = await onRequestRateLimit(
					new Request(innerURL, {
						method: "POST",
						headers: rateLimitHeaders,
						body: JSON.stringify({ provider: ctx.query.provider }),
					}),
					ctx.context,
				);
				if (rateLimitResponse) {
					return rateLimitResponse;
				}
			}

			const sourceHeaders = ctx.headers ?? ctx.request?.headers;
			const headers = new Headers();
			for (const name of ALLOWED_OAUTH_INIT_HEADERS) {
				const value = sourceHeaders?.get(name);
				if (value) {
					headers.set(name, value);
				}
			}

			const onRequestHeaders = new Headers(headers);
			const captchaResponse = sourceHeaders?.get("x-captcha-response");
			if (captchaResponse) {
				onRequestHeaders.set("x-captcha-response", captchaResponse);
			}
			let innerRequest = new Request(innerURL, {
				method: "POST",
				headers: onRequestHeaders,
			});
			const innerAuthContext = {
				...ctx.context,
				session: null,
				newSession: null,
			};

			// Preserve plugin onRequest guards (such as CAPTCHA) configured for
			// /sign-in/social while keeping ambient auth headers stripped.
			for (const plugin of ctx.context.options.plugins || []) {
				if (plugin.onRequest) {
					const pluginRes = await plugin.onRequest(
						innerRequest,
						innerAuthContext,
					);
					if (pluginRes && "response" in pluginRes) {
						return pluginRes.response;
					}
					if (pluginRes && "request" in pluginRes) {
						innerRequest = pluginRes.request;
					}
				}
			}

			const dispatchHeaders = new Headers(innerRequest.headers);
			dispatchHeaders.delete("x-captcha-response");
			const dispatchRequest = new Request(innerRequest.url, {
				method: "POST",
				headers: dispatchHeaders,
			});

			const result = (await runWithRequestState(new WeakMap(), () =>
				dispatchAuthEndpoint(signInSocialEndpoint, {
					context: innerAuthContext,
					request: dispatchRequest,
					headers: dispatchHeaders,
					method: "POST",
					query,
					body: {
						provider: ctx.query.provider,
					},
					asResponse: false,
					returnHeaders: true,
				}),
			)) as
				| Response
				| {
						headers: Headers | null;
						response:
							| Response
							| {
									url: string | undefined;
									redirect: boolean;
									user?: User & Record<string, any>;
									token?: string;
							  };
				  };

			if (result instanceof Response) {
				return result;
			}

			if (result.response instanceof Response) {
				if (!result.headers) {
					return result.response;
				}
				const mergedHeaders = new Headers(result.response.headers);
				for (const cookie of result.headers.getSetCookie()) {
					mergedHeaders.append("set-cookie", cookie);
				}
				result.headers.forEach((value, key) => {
					if (key.toLowerCase() === "set-cookie") return;
					if (!mergedHeaders.has(key)) {
						mergedHeaders.set(key, value);
					}
				});
				return new Response(result.response.body, {
					status: result.response.status,
					statusText: result.response.statusText,
					headers: mergedHeaders,
				});
			}

			for (const cookie of result.headers?.getSetCookie() ?? []) {
				ctx.responseHeaders.append("set-cookie", cookie);
			}

			if (isAPIError(result.response)) {
				throw result.response;
			}

			if (result.response.url && result.response.redirect) {
				ctx.setHeader("Location", result.response.url);
				ctx.setStatus(302);
				return;
			}
			return ctx.json(result.response);
		},
	);
};

const electronTransferUserQuerySchema = z.object({
	client_id: z.string(),
	state: z.string(),
	code_challenge: z.string(),
});
const electronTransferUserBodySchema = z.object({
	callbackURL: z.string().optional(),
});

export const electronTransferUser = (
	opts: ElectronOptions,
	{
		handleTransfer,
	}: {
		handleTransfer: (
			ctx: GenericEndpointContext,
			payload: {
				client_id: string;
				state: string;
				code_challenge: string;
			},
			sourceSession: NonNullable<GenericEndpointContext["context"]["session"]>,
		) => Promise<string | null>;
	},
) =>
	createAuthEndpoint(
		"/electron/transfer-user",
		{
			method: "POST",
			query: electronTransferUserQuerySchema,
			body: electronTransferUserBodySchema,
			use: [sensitiveSessionMiddleware],
			requireHeaders: true,
			metadata: {
				noStore: true,
				openapi: {
					description: "Transfer the user to the electron app",
					operationId: "electronTransferUser",
					responses: {
						200: {
							description:
								"Returns the URL to redirect to and if the redirect should be performed",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											url: {
												type: "string",
												nullable: true,
											},
											redirect: {
												type: "boolean",
											},
											electron_authorization_code: {
												type: "string",
											},
										},
										required: [
											"url",
											"redirect",
											"electron_authorization_code",
										],
									},
								},
							},
						},
					},
				},
			},
		},
		async (ctx) => {
			if (ctx.query.client_id !== (opts.clientID || "electron")) {
				throw APIError.from(
					"BAD_REQUEST",
					ELECTRON_ERROR_CODES.INVALID_CLIENT_ID,
				);
			}
			const identifier = await handleTransfer(
				ctx,
				ctx.query,
				ctx.context.session,
			);
			if (identifier === null) {
				throw APIError.from("UNAUTHORIZED", {
					message: "Unauthorized",
					code: "UNAUTHORIZED",
				});
			}

			return ctx.json({
				url: ctx.body.callbackURL ? ctx.body.callbackURL : null,
				redirect: ctx.body.callbackURL ? true : false,
				electron_authorization_code: identifier,
			});
		},
	);
