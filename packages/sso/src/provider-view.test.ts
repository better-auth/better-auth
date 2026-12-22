import { describe, expect, it } from "vitest";
import { toCallbackProvider } from "./provider-view";
import type { SSOOptions, SSOProvider } from "./types";

const oidcConfig = {
	issuer: "https://idp.example.com",
	clientId: "client-id",
	clientSecret: "client-secret",
	pkce: true,
	discoveryEndpoint: "https://idp.example.com/.well-known/openid-configuration",
};
const samlConfig = {
	issuer: "https://idp.example.com",
	entryPoint: "https://idp.example.com/sso",
	cert: "certificate",
	callbackUrl: "https://app.example.com/callback",
	privateKey: "saml-private-key",
	idpMetadata: { encPrivateKey: "idp-enc-private-key" },
	spMetadata: { privateKeyPass: "sp-private-key-pass" },
};

function provider(configs: Record<string, unknown>): SSOProvider<SSOOptions> {
	return {
		providerId: "acme",
		issuer: "https://idp.example.com",
		domain: "example.com",
		userId: "user-1",
		...configs,
	} as unknown as SSOProvider<SSOOptions>;
}

describe("toCallbackProvider", () => {
	it("parses stored configs without their credentials", () => {
		const result = toCallbackProvider(
			provider({
				oidcConfig: JSON.stringify(oidcConfig),
				samlConfig: JSON.stringify(samlConfig),
			}),
		);

		expect(result.oidcConfig).toEqual({
			issuer: oidcConfig.issuer,
			clientId: "client-id",
			pkce: true,
			discoveryEndpoint: oidcConfig.discoveryEndpoint,
		});
		expect(result.samlConfig).toMatchObject({
			entryPoint: samlConfig.entryPoint,
			cert: "certificate",
		});
		const serialized = JSON.stringify(result);
		for (const credential of [
			"client-secret",
			"saml-private-key",
			"idp-enc-private-key",
			"sp-private-key-pass",
		]) {
			expect(serialized).not.toContain(credential);
		}
	});

	it("drops the private_key_jwt signing key of a defaultSSO provider", () => {
		const result = toCallbackProvider(
			provider({
				samlConfig,
				privateKey: {
					privateKeyPem: "oidc-signing-key-pem",
					privateKeyJwk: { kty: "EC", d: "oidc-signing-key-jwk" },
				},
			}),
		);

		expect(result).not.toHaveProperty("privateKey");
		const serialized = JSON.stringify(result);
		expect(serialized).not.toContain("oidc-signing-key-pem");
		expect(serialized).not.toContain("oidc-signing-key-jwk");
	});

	it("drops credentials from configs that are already objects", () => {
		const result = toCallbackProvider(provider({ oidcConfig, samlConfig }));

		expect(result.oidcConfig).toMatchObject({ clientId: "client-id" });
		expect(result.oidcConfig).not.toHaveProperty("clientSecret");
		expect(result.samlConfig).toMatchObject({ cert: "certificate" });
		const serialized = JSON.stringify(result);
		expect(serialized).not.toContain("client-secret");
		expect(serialized).not.toContain("private-key");
	});

	it("drops a missing or malformed stored config", () => {
		const result = toCallbackProvider(
			provider({ oidcConfig: null, samlConfig: "{not json" }),
		);

		expect(result.oidcConfig).toBeUndefined();
		expect(result.samlConfig).toBeUndefined();
	});
});
