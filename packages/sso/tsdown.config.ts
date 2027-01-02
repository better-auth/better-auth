import { defineConfig } from "tsdown";

const samlRuntimePattern =
	/(?:\/samlify|\/routes\/(?:helpers|saml-pipeline|saml-runtime)|\/saml\/(?:algorithms|assertions|parser|response-binding|response-validation))\.[tj]s$/;

export default defineConfig([
	{
		dts: false,
		format: ["esm"],
		entry: ["./src/index.ts", "./src/client.ts"],
		treeshake: true,
		clean: true,
		inputOptions: {
			preserveEntrySignatures: "allow-extension",
		},
		outputOptions: {
			codeSplitting: {
				includeDependenciesRecursively: false,
				groups: [
					{
						name: "saml-runtime",
						priority: 20,
						test: (id) => samlRuntimePattern.test(id.replace(/\\/g, "/")),
					},
					{
						name: "sso-core",
						priority: 10,
						test: (id) => {
							const normalized = id.replace(/\\/g, "/");
							return (
								normalized.includes("/packages/sso/src/") &&
								!normalized.endsWith("/packages/sso/src/index.ts") &&
								!normalized.endsWith("/packages/sso/src/client.ts") &&
								!normalized.endsWith("/packages/sso/src/version.ts") &&
								!samlRuntimePattern.test(normalized)
							);
						},
					},
				],
			},
		},
	},
	{
		dts: { build: true, incremental: true, emitDtsOnly: true },
		format: ["esm"],
		entry: ["./src/index.ts", "./src/client.ts"],
		clean: false,
	},
]);
