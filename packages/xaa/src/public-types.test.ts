import type {
	OAuthProviderExtension,
	OAuthTokenExchangeResponse,
} from "@better-auth/oauth-provider";
import type {
	XaaAccessTokenIssuedEvent,
	XaaAuthorizationDetail,
	XaaIdJagClaims,
	XaaIdJagIssuedEvent,
	XaaIdpOptions,
	XaaOptions,
	XaaResourceServerOptions,
	XaaSamlNameIdSubjectIdentifier,
	XaaTrustedIssuerConfig,
} from "@better-auth/xaa";
import { describe, expect, expectTypeOf, it } from "vitest";
import * as xaaExports from "./index";

describe("public XAA surface", () => {
	it("exports plugin, extension factory, and protocol URI constants", () => {
		expect(xaaExports).toHaveProperty("xaa");
		expect(xaaExports).toHaveProperty("createXaaOAuthExtension");
		expect(xaaExports.XAA_TOKEN_EXCHANGE_GRANT_TYPE).toBe(
			"urn:ietf:params:oauth:grant-type:token-exchange",
		);
		expect(xaaExports.XAA_JWT_BEARER_GRANT_TYPE).toBe(
			"urn:ietf:params:oauth:grant-type:jwt-bearer",
		);
		expect(xaaExports.XAA_JWT_DPOP_GRANT_TYPE).toBe(
			"urn:ietf:params:oauth:grant-type:jwt-dpop",
		);
		expect(xaaExports.XAA_ID_JAG_TOKEN_TYPE).toBe(
			"urn:ietf:params:oauth:token-type:id-jag",
		);
		expect(xaaExports.XAA_ID_JAG_GRANT_PROFILE).toBe(
			"urn:ietf:params:oauth:grant-profile:id-jag",
		);
		expect(xaaExports.XAA_ID_JAG_JWT_TYP).toBe("oauth-id-jag+jwt");

		expectTypeOf<
			typeof xaaExports.createXaaOAuthExtension
		>().returns.toEqualTypeOf<OAuthProviderExtension>();
		expectTypeOf<XaaOptions["idp"]>().toEqualTypeOf<
			XaaIdpOptions | undefined
		>();
		expectTypeOf<XaaOptions["resourceServer"]>().toEqualTypeOf<
			XaaResourceServerOptions | undefined
		>();
		expectTypeOf<XaaIdJagClaims["client_id"]>().toEqualTypeOf<string>();
		expectTypeOf<
			XaaSamlNameIdSubjectIdentifier["format"]
		>().toEqualTypeOf<"saml-nameid">();
		expectTypeOf<XaaAuthorizationDetail["type"]>().toEqualTypeOf<string>();
		expectTypeOf<XaaTrustedIssuerConfig["issuer"]>().toEqualTypeOf<string>();
		expectTypeOf<
			XaaIdJagIssuedEvent["claims"]
		>().toEqualTypeOf<XaaIdJagClaims>();
		expectTypeOf<XaaAccessTokenIssuedEvent["scopes"]>().toEqualTypeOf<
			string[]
		>();
		expectTypeOf<OAuthTokenExchangeResponse["token_type"]>().toEqualTypeOf<
			"Bearer" | "DPoP" | "N_A"
		>();
	});
});
