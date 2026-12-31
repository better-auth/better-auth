import type {
	AuthMethod,
	ClientRegistrationEndSessionInput,
	ClientRegistrationRequest,
	GrantType,
	IssueAuthorizationCodeParams,
	OAuthClient,
	OAuthClientAdministrativeResponse,
	OAuthClientRegistrationResponse,
	OAuthOptions,
	OAuthTokenRevokedEvent,
	ResourceServerMetadata,
	SchemaClient,
	Scope,
	TokenEndpointAuthMethod,
	VerificationValue,
} from "@better-auth/oauth-provider";
import { oauthProvider } from "@better-auth/oauth-provider";
import { betterAuth } from "better-auth";
import type { BetterAuthOptions, User } from "better-auth/types";
import { describe, expectTypeOf, it } from "vitest";

type ClientPrivilegeAction = Parameters<
	NonNullable<OAuthOptions["clientPrivileges"]>
>[0]["action"];
type ClientPrivilegeContext = Parameters<
	NonNullable<OAuthOptions["clientPrivileges"]>
>[0];

describe("public oauth-provider types", () => {
	it("types the registered-client logout policy from the package entrypoint", () => {
		expectTypeOf<
			ClientRegistrationEndSessionInput["registrationSource"]
		>().toEqualTypeOf<
			"dynamic" | "clientMetadataDocument" | "createOAuthClient"
		>();
		expectTypeOf<
			ClientRegistrationEndSessionInput["client"]["client_id"]
		>().toEqualTypeOf<string>();
		expectTypeOf<
			ClientRegistrationEndSessionInput["client"]
		>().not.toHaveProperty("enable_end_session");
		expectTypeOf<
			OAuthOptions["clientRegistrationEnableEndSession"]
		>().toEqualTypeOf<
			| boolean
			| ((
					input: ClientRegistrationEndSessionInput,
			  ) => boolean | Promise<boolean>)
			| undefined
		>();
	});

	it("exports the signed-query verifier with a server-side secret", () => {
		expectTypeOf<
			typeof import("@better-auth/oauth-provider").verifyOAuthQueryParams
		>().toEqualTypeOf<
			(oauth_query: string, secret: string) => Promise<boolean>
		>();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9378
	 */
	it("exports option helper types from the package entrypoint", () => {
		expectTypeOf<OAuthOptions["grantTypes"]>().toEqualTypeOf<
			GrantType[] | undefined
		>();
		expectTypeOf<OAuthOptions["assertionClockTolerance"]>().toEqualTypeOf<
			number | undefined
		>();
		expectTypeOf<TokenEndpointAuthMethod>().toEqualTypeOf<
			AuthMethod | "none"
		>();
		expectTypeOf<OAuthClient["application_type"]>().toEqualTypeOf<
			"web" | "native" | null | undefined
		>();
		expectTypeOf<SchemaClient["applicationType"]>().toEqualTypeOf<
			"web" | "native" | null | undefined
		>();
		expectTypeOf<ClientRegistrationRequest["application_type"]>().toEqualTypeOf<
			"web" | "native" | undefined
		>();
		expectTypeOf<OAuthOptions>().not.toHaveProperty(
			"clientCredentialGrantDefaultScopes",
		);
		expectTypeOf<ClientRegistrationRequest>().not.toHaveProperty("public");
		expectTypeOf<ClientRegistrationRequest>().not.toHaveProperty("type");
		expectTypeOf<OAuthClient>().not.toHaveProperty("public");
		expectTypeOf<OAuthClient>().not.toHaveProperty("type");
		expectTypeOf<OAuthClientRegistrationResponse["resources"]>().toEqualTypeOf<
			string[] | undefined
		>();
		expectTypeOf<OAuthClientRegistrationResponse>().not.toHaveProperty(
			"client_credentials_scopes",
		);
		expectTypeOf<
			OAuthClientAdministrativeResponse["resources"]
		>().toEqualTypeOf<string[] | undefined>();
		expectTypeOf<
			OAuthClientAdministrativeResponse["client_credentials_scopes"]
		>().toEqualTypeOf<Scope[]>();
		expectTypeOf<OAuthClientAdministrativeResponse>().not.toHaveProperty(
			"public",
		);
		expectTypeOf<OAuthClientAdministrativeResponse>().not.toHaveProperty(
			"type",
		);
		expectTypeOf<SchemaClient>().toHaveProperty("applicationType");
		expectTypeOf<SchemaClient>().toHaveProperty("clientCredentialsScopes");
		expectTypeOf<SchemaClient>().not.toHaveProperty("public");
		expectTypeOf<SchemaClient>().not.toHaveProperty("type");
		expectTypeOf<"configure-client-credentials-scopes">().toMatchTypeOf<ClientPrivilegeAction>();
		expectTypeOf<"configure-client-credentials">().not.toMatchTypeOf<ClientPrivilegeAction>();
		expectTypeOf<ClientPrivilegeContext["clientId"]>().toEqualTypeOf<
			string | undefined
		>();
	});

	it("narrows onTokenRevoked events by the presented token type", () => {
		expectTypeOf<
			Parameters<NonNullable<OAuthOptions["onTokenRevoked"]>>[0]
		>().toEqualTypeOf<OAuthTokenRevokedEvent>();
		type Revoked<Type extends OAuthTokenRevokedEvent["type"]> = Extract<
			OAuthTokenRevokedEvent,
			{ type: Type }
		>;
		expectTypeOf<
			Revoked<"access_token">["reason"]
		>().toEqualTypeOf<"revocation_request">();
		expectTypeOf<Revoked<"access_token">["jti"]>().toEqualTypeOf<
			string | undefined
		>();
		expectTypeOf<Revoked<"access_token">>().not.toHaveProperty("grantId");
		expectTypeOf<Revoked<"refresh_token">["reason"]>().toEqualTypeOf<
			"revocation_request" | "reuse_detected"
		>();
		expectTypeOf<Revoked<"refresh_token">["userId"]>().toEqualTypeOf<string>();
		expectTypeOf<Revoked<"refresh_token">["grantId"]>().toEqualTypeOf<
			string | undefined
		>();
		expectTypeOf<
			Revoked<"authorization_code">["grantId"]
		>().toEqualTypeOf<string>();
		expectTypeOf<OAuthTokenRevokedEvent["expiresAt"]>().toEqualTypeOf<Date>();

		// The documented feed: JWTs by `jti`, every other revocation by grant.
		const revoked: string[] = [];
		const onTokenRevoked: OAuthOptions["onTokenRevoked"] = (event) => {
			if (event.type === "access_token") {
				if (event.jti) revoked.push(event.jti);
			} else if (event.grantId) {
				revoked.push(event.grantId);
			}
		};
		expectTypeOf(onTokenRevoked).not.toBeUndefined();
	});

	/**
	 * @see https://datatracker.ietf.org/doc/html/rfc9728#section-2
	 */
	it("types protected resource metadata arrays as in RFC 9728", () => {
		expectTypeOf<
			ResourceServerMetadata["authorization_details_types_supported"]
		>().toEqualTypeOf<string[] | undefined>();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10414
	 */
	it("types serverContext from issueAuthorizationCode to the token request", () => {
		expectTypeOf<IssueAuthorizationCodeParams["serverContext"]>().toEqualTypeOf<
			Record<string, unknown> | undefined
		>();
		expectTypeOf<VerificationValue["serverContext"]>().toEqualTypeOf<
			Record<string, unknown> | undefined
		>();
		expectTypeOf<
			NonNullable<
				Parameters<
					NonNullable<OAuthOptions["customTokenResponseFields"]>
				>[0]["verificationValue"]
			>["serverContext"]
		>().toEqualTypeOf<Record<string, unknown> | undefined>();
	});

	it("names the beforeAuthorization request query, as the other authorization methods do", () => {
		type Input = Parameters<
			NonNullable<OAuthOptions["beforeAuthorization"]>
		>[0];
		expectTypeOf<Input>().toHaveProperty("query");
		expectTypeOf<Input>().not.toHaveProperty("request");
		expectTypeOf<Input["query"]>().not.toHaveProperty("request_uri");
		expectTypeOf<Input["query"]>().toHaveProperty("acr_values");
		expectTypeOf<Input["pushed"]>().toEqualTypeOf<boolean>();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10652
	 */
	it("infers user additionalFields in custom claim callbacks", () => {
		const authOptions = {
			user: {
				additionalFields: {
					phoneNumber: { type: "string", required: true },
					nickname: { type: "string", required: false },
				},
			},
		} satisfies BetterAuthOptions;

		type CustomOptions = OAuthOptions<Scope[], typeof authOptions>;
		type UserInfoUser = Parameters<
			NonNullable<CustomOptions["customUserInfoClaims"]>
		>[0]["user"];
		type IdTokenUser = Parameters<
			NonNullable<CustomOptions["customIdTokenClaims"]>
		>[0]["user"];
		type AccessTokenUser = Parameters<
			NonNullable<CustomOptions["customAccessTokenClaims"]>
		>[0]["user"];

		expectTypeOf<UserInfoUser["phoneNumber"]>().toEqualTypeOf<string>();
		expectTypeOf<UserInfoUser["nickname"]>().toEqualTypeOf<
			string | null | undefined
		>();
		expectTypeOf<IdTokenUser["phoneNumber"]>().toEqualTypeOf<string>();
		expectTypeOf<IdTokenUser["nickname"]>().toEqualTypeOf<
			string | null | undefined
		>();
		expectTypeOf<AccessTokenUser>().toEqualTypeOf<
			UserInfoUser | null | undefined
		>();

		// Default OAuthOptions preserves the wide Record<string, unknown> user type.
		expectTypeOf<
			Parameters<NonNullable<OAuthOptions["customUserInfoClaims"]>>[0]["user"]
		>().toEqualTypeOf<User & Record<string, unknown>>();

		// Inferred via the optional authOptions argument (matches customSession).
		const _createAuth = () =>
			betterAuth({
				...authOptions,
				plugins: [
					oauthProvider(
						{
							loginPage: "/sign-in",
							consentPage: "/consent",
							customUserInfoClaims: ({ user }) => {
								expectTypeOf(user.phoneNumber).toEqualTypeOf<string>();
								expectTypeOf(user.nickname).toEqualTypeOf<
									string | null | undefined
								>();
								return {
									phoneNumber: user.phoneNumber,
									nickname: user.nickname,
								};
							},
							customIdTokenClaims: ({ user }) => {
								expectTypeOf(user.phoneNumber).toEqualTypeOf<string>();
								expectTypeOf(user.nickname).toEqualTypeOf<
									string | null | undefined
								>();
								return {
									phoneNumber: user.phoneNumber,
								};
							},
							customAccessTokenClaims: ({ user }) => {
								expectTypeOf(user?.phoneNumber).toEqualTypeOf<
									string | undefined
								>();
								expectTypeOf(user?.nickname).toEqualTypeOf<
									string | null | undefined
								>();
								return {
									phoneNumber: user?.phoneNumber,
								};
							},
						},
						authOptions,
					),
				],
			});

		// Inferred via explicit auth options type argument.
		const _createAuthWithGeneric = () =>
			betterAuth({
				...authOptions,
				plugins: [
					oauthProvider<typeof authOptions>({
						loginPage: "/sign-in",
						consentPage: "/consent",
						customUserInfoClaims: ({ user }) => {
							expectTypeOf(user.phoneNumber).toEqualTypeOf<string>();
							return { phoneNumber: user.phoneNumber };
						},
						customIdTokenClaims: ({ user }) => {
							expectTypeOf(user.phoneNumber).toEqualTypeOf<string>();
							return { phoneNumber: user.phoneNumber };
						},
						customAccessTokenClaims: ({ user }) => {
							expectTypeOf(user?.phoneNumber).toEqualTypeOf<
								string | undefined
							>();
							return { phoneNumber: user?.phoneNumber };
						},
					}),
				],
			});

		expectTypeOf(_createAuth).toBeFunction();
		expectTypeOf(_createAuthWithGeneric).toBeFunction();

		// Legacy explicit first type argument remains OAuthOptions (no breaking change).
		const _createAuthWithLegacyGeneric = () =>
			betterAuth({
				plugins: [
					oauthProvider<{ loginPage: string; consentPage: string }>({
						loginPage: "/sign-in",
						consentPage: "/consent",
					}),
					oauthProvider<OAuthOptions<Scope[]>>({
						loginPage: "/sign-in",
						consentPage: "/consent",
						customUserInfoClaims: ({ user }) => {
							expectTypeOf(user).toEqualTypeOf<
								User & Record<string, unknown>
							>();
							return { sub: user.id };
						},
					}),
				],
			});

		// Pre-typed OAuthOptions object passed with one argument (no second arg).
		const typedOAuthOptions: OAuthOptions<Scope[], typeof authOptions> = {
			loginPage: "/sign-in",
			consentPage: "/consent",
			customUserInfoClaims: ({ user }) => {
				expectTypeOf(user.phoneNumber).toEqualTypeOf<string>();
				return { phoneNumber: user.phoneNumber };
			},
			customIdTokenClaims: ({ user }) => {
				expectTypeOf(user.phoneNumber).toEqualTypeOf<string>();
				return { phoneNumber: user.phoneNumber };
			},
			customAccessTokenClaims: ({ user }) => {
				expectTypeOf(user?.phoneNumber).toEqualTypeOf<string | undefined>();
				return { phoneNumber: user?.phoneNumber };
			},
		};
		const _createAuthWithPreTypedOptions = () =>
			betterAuth({
				...authOptions,
				plugins: [oauthProvider(typedOAuthOptions)],
			});

		// Default 1-arg call keeps User & Record<string, unknown>.
		const _createAuthWithDefault = () =>
			betterAuth({
				plugins: [
					oauthProvider({
						loginPage: "/sign-in",
						consentPage: "/consent",
						customUserInfoClaims: ({ user }) => {
							expectTypeOf(user).toEqualTypeOf<
								User & Record<string, unknown>
							>();
							return { sub: user.id };
						},
					}),
				],
			});

		// Real type errors in unannotated callbacks must still be rejected.
		const _rejectInvalidCallback = () =>
			oauthProvider({
				loginPage: "/sign-in",
				consentPage: "/consent",
				customUserInfoClaims: ({ user }) => {
					// @ts-expect-error user.name is string, not number
					const bad: number = user.name;
					return { bad };
				},
			});

		expectTypeOf(_createAuthWithLegacyGeneric).toBeFunction();
		expectTypeOf(_createAuthWithPreTypedOptions).toBeFunction();
		expectTypeOf(_createAuthWithDefault).toBeFunction();
		expectTypeOf(_rejectInvalidCallback).toBeFunction();
	});
});
