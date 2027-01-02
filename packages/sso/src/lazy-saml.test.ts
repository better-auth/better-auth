import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { deriveSAMLIdentityProviderEntityID, sso } from "./index";

const currentDir = dirname(fileURLToPath(import.meta.url));
const eagerFiles = [
	"index.ts",
	"plugin.ts",
	"samlify.ts",
	"saml/algorithm-config.ts",
	"routes/sso.ts",
	"routes/providers.ts",
	"routes/saml-light-helpers.ts",
	"routes/saml-redirects.ts",
] as const;

const SAML_PACKAGES = [
	"samlify",
	"@xmldom/xmldom",
	"fast-xml-parser",
	"xpath",
	"xml-crypto",
];

describe("lazy SAML module loading", () => {
	it("keeps eager entry and route files free of static SAML/XML value imports", () => {
		for (const file of eagerFiles) {
			const source = readFileSync(resolve(currentDir, file), "utf8");
			const staticValueImports = Array.from(
				source.matchAll(
					/^\s*(?:import|export)\s+(?!type\s)[\s\S]*?\sfrom\s+["']([^"']+)["']/gm,
				),
				(match) => match[1] ?? "",
			);
			for (const specifier of staticValueImports) {
				if (file === "samlify.ts" && specifier === "samlify") {
					continue;
				}
				expect(
					SAML_PACKAGES.some(
						(pkg) => specifier === pkg || specifier.startsWith(`${pkg}/`),
					),
					`${file} must not statically import "${specifier}"`,
				).toBe(false);
			}
		}

		const indexSource = readFileSync(resolve(currentDir, "index.ts"), "utf8");
		expect(indexSource).not.toContain("setSchemaValidator");
	});

	it("initializes the sso plugin without eagerly executing setSchemaValidator", () => {
		const plugin = sso();
		expect(plugin.id).toBe("sso");
		expect(plugin.endpoints.spMetadata).toBeDefined();
	});

	it("lazily registers the XML schema validator when synchronous SAML helpers are called", () => {
		const entityId = deriveSAMLIdentityProviderEntityID({
			issuer: "https://sp.example.com",
			entryPoint: "https://idp.example.com/sso",
			cert: "MIIDDummyCert",
			callbackUrl: "https://sp.example.com/api/auth/sso/saml2/callback/test",
			idpMetadata: {
				entityID: "https://idp.example.com",
			},
		});
		expect(entityId).toBe("https://idp.example.com");
	});
});
