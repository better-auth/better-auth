import fs, { existsSync } from "node:fs";
import path from "node:path";
// @ts-expect-error
import babelPresetReact from "@babel/preset-react";
// @ts-expect-error
import babelPresetTypeScript from "@babel/preset-typescript";
import type { AuthContext, BetterAuthOptions } from "@better-auth/core";
import { BetterAuthError } from "@better-auth/core/error";
import { loadConfig } from "c12";
import type { TsConfigResult } from "get-tsconfig";
import { createPathsMatcher, getTsconfig, parseTsconfig } from "get-tsconfig";
import type { JitiOptions } from "jiti";
import { addCloudflareVirtualModules } from "./cloudflare-virtual-modules";
import { addSvelteKitVirtualModules } from "./sveltekit-virtual-modules";
import { getViteAssetStub } from "./vite-virtual-modules";

let possiblePaths = [
	"auth.ts",
	"auth.tsx",
	"auth.js",
	"auth.jsx",
	"auth.server.js",
	"auth.server.ts",
	"auth/index.ts",
	"auth/index.tsx",
	"auth/index.js",
	"auth/index.jsx",
	"auth/index.server.js",
	"auth/index.server.ts",
];

possiblePaths = [
	...possiblePaths,
	...possiblePaths.map((it) => `lib/server/${it}`),
	...possiblePaths.map((it) => `server/auth/${it}`),
	...possiblePaths.map((it) => `server/${it}`),
	...possiblePaths.map((it) => `auth/${it}`),
	...possiblePaths.map((it) => `lib/${it}`),
	...possiblePaths.map((it) => `utils/${it}`),
];
possiblePaths = [
	...possiblePaths,
	...possiblePaths.map((it) => `src/${it}`),
	...possiblePaths.map((it) => `app/${it}`),
];

type PathsMatcher = (specifier: string) => string[];

/** Reads `references` from raw tsconfig JSON (stripped out by `parseTsconfig`). */
function readRawTsconfigReferences(
	tsconfigPath: string,
): Array<{ path: string }> | undefined {
	try {
		const text = fs.readFileSync(tsconfigPath, "utf-8");
		const stripped = text
			.replace(/\\"|"(?:\\"|[^"])*"|(\/\/.*|\/\*[\s\S]*?\*\/)/g, (m, g) =>
				g ? "" : m,
			)
			.replace(/,(?=\s*[}\]])/g, "");
		const raw = JSON.parse(stripped);
		return raw.references;
	} catch {
		return undefined;
	}
}

/** Recursively collects tsconfigs reachable via `references`. */
function collectReferencedTsconfigs(
	tsconfigPath: string,
	visited = new Set<string>(),
): TsConfigResult[] {
	const result: TsConfigResult[] = [];
	const refs = readRawTsconfigReferences(tsconfigPath);
	if (!refs) return result;

	const configDir = path.dirname(tsconfigPath);
	for (const ref of refs) {
		const resolvedRef = path.resolve(configDir, ref.path);
		const refTsconfigPath = resolvedRef.endsWith(".json")
			? resolvedRef
			: path.join(resolvedRef, "tsconfig.json");

		if (visited.has(refTsconfigPath)) continue;
		visited.add(refTsconfigPath);

		try {
			const refConfig = parseTsconfig(refTsconfigPath);
			result.push({ path: refTsconfigPath, config: refConfig });
		} catch {
			continue;
		}

		result.push(...collectReferencedTsconfigs(refTsconfigPath, visited));
	}
	return result;
}

/**
 * Ordered `paths` matchers from the project tsconfig and any referenced
 * tsconfigs, following TypeScript canonical resolution semantics.
 * @see https://github.com/microsoft/TypeScript/blob/main/src/compiler/moduleNameResolver.ts
 */
function collectPathsMatchers(cwd: string): PathsMatcher[] {
	const configName = fs.existsSync(path.join(cwd, "tsconfig.json"))
		? "tsconfig.json"
		: "jsconfig.json";
	const tsconfig = getTsconfig(cwd, configName);
	if (!tsconfig) return [];

	const matchers: PathsMatcher[] = [];
	try {
		const mainMatcher = createPathsMatcher(tsconfig);
		if (mainMatcher) matchers.push(mainMatcher);
		for (const refTsconfig of collectReferencedTsconfigs(tsconfig.path)) {
			const refMatcher = createPathsMatcher(refTsconfig);
			if (refMatcher) matchers.push(refMatcher);
		}
	} catch (error) {
		console.error(error);
		throw new BetterAuthError("Error parsing tsconfig.json");
	}
	return matchers;
}

/**
 * Source file extensions jiti can load. Shared between the jiti `extensions`
 * option and `resolveCandidateFile` so both stay in sync.
 */
const SOURCE_EXTENSIONS = [
	".ts",
	".tsx",
	".mts",
	".cts",
	".js",
	".jsx",
	".mjs",
	".cjs",
] as const;

const SOURCE_EXTENSIONS_SET: ReadonlySet<string> = new Set(SOURCE_EXTENSIONS);

/** Probes a candidate as-is, with known extensions, and as a directory index. */
function resolveCandidateFile(candidate: string): string | undefined {
	try {
		if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
			return candidate;
		}
	} catch {}
	// A candidate that already has a known extension is either the exact
	// target or does not exist; extension and index probing would be noise.
	if (SOURCE_EXTENSIONS_SET.has(path.extname(candidate))) {
		return undefined;
	}
	for (const ext of SOURCE_EXTENSIONS) {
		const withExt = candidate + ext;
		if (fs.existsSync(withExt)) return withExt;
	}
	for (const ext of SOURCE_EXTENSIONS) {
		const asIndex = path.join(candidate, `index${ext}`);
		if (fs.existsSync(asIndex)) return asIndex;
	}
	return undefined;
}

function resolveWithMatchers(
	specifier: string,
	matchers: PathsMatcher[],
): string | undefined {
	for (const matcher of matchers) {
		for (const candidate of matcher(specifier)) {
			const resolved = resolveCandidateFile(candidate);
			if (resolved) return resolved;
		}
	}
	return undefined;
}

interface StringLiteralNode {
	type: "StringLiteral";
	value: string;
}
interface BabelNodePath<Node> {
	node: Node;
}
interface BabelTypes {
	isIdentifier(node: unknown): node is { name: string };
	isImport(node: unknown): boolean;
	isStringLiteral(node: unknown): node is StringLiteralNode;
}

/**
 * Callees whose first string argument is a module specifier. `jitiImport` is
 * a jiti-side preprocessor artifact observed in the AST; revisit on jiti
 * major version bumps (the regression suite catches a rename but not the why).
 */
const LOADER_IDENTIFIERS = new Set(["require", "import", "jitiImport"]);

/**
 * Rewrites aliased specifiers at AST level. Required because jiti's `alias`
 * option only supports prefix matching and cannot express mid-path wildcards.
 *
 * Matchers always take precedence over native resolution, mirroring
 * TypeScript's own `paths` → `node_modules` order.
 */
function createRewriteImportPathsPlugin(matchers: PathsMatcher[]) {
	return ({ types: t }: { types: BabelTypes }) => {
		const rewrite = (source: StringLiteralNode | null | undefined): void => {
			if (!source) return;
			// Vite asset/query imports have no file on disk; stub them first so a
			// resolved alias prefix never sends them down the filesystem path.
			const stub = getViteAssetStub(source.value);
			if (stub) {
				source.value = stub;
				return;
			}
			const resolved = resolveWithMatchers(source.value, matchers);
			if (resolved) source.value = resolved;
		};
		return {
			visitor: {
				ImportDeclaration(p: BabelNodePath<{ source: StringLiteralNode }>) {
					rewrite(p.node.source);
				},
				ExportNamedDeclaration(
					p: BabelNodePath<{ source: StringLiteralNode | null }>,
				) {
					rewrite(p.node.source);
				},
				ExportAllDeclaration(p: BabelNodePath<{ source: StringLiteralNode }>) {
					rewrite(p.node.source);
				},
				ImportExpression(p: BabelNodePath<{ source: unknown }>) {
					// Only string literal sources can be statically rewritten.
					if (t.isStringLiteral(p.node.source)) rewrite(p.node.source);
				},
				CallExpression(
					p: BabelNodePath<{
						callee: unknown;
						arguments: unknown[];
					}>,
				) {
					const { callee, arguments: args } = p.node;
					const first = args[0];
					if (!t.isStringLiteral(first)) return;
					const isKnownLoader =
						(t.isIdentifier(callee) && LOADER_IDENTIFIERS.has(callee.name)) ||
						t.isImport(callee);
					if (!isKnownLoader) return;
					rewrite(first);
				},
			},
		};
	};
}

/** Virtual module aliases; real tsconfig paths go through the babel plugin. */
function getVirtualModuleAliases(): Record<string, string> {
	const result: Record<string, string> = {};
	addSvelteKitVirtualModules(result);
	addCloudflareVirtualModules(result);
	return result;
}
/**
 * .tsx files are not supported by Jiti.
 */
const jitiOptions = (cwd: string): JitiOptions => {
	const matchers = collectPathsMatchers(cwd);
	// The plugin always runs: even with no tsconfig paths, it stubs Vite asset
	// and query imports (`?raw`, `.css`, `.svg`, ...) that jiti cannot load.
	const plugins = [createRewriteImportPathsPlugin(matchers)];
	return {
		transformOptions: {
			babel: {
				presets: [
					[
						babelPresetTypeScript,
						{
							isTSX: true,
							allExtensions: true,
						},
					],
					[babelPresetReact, { runtime: "automatic" }],
				],
				plugins,
			},
		},
		extensions: [...SOURCE_EXTENSIONS],
		alias: getVirtualModuleAliases(),
		virtualModules: {
			"server-only": {},
		},
	};
};

type AuthFactory = (...args: unknown[]) => unknown;

/** Exported factory names accepted when no auth instance is exported. */
const FACTORY_EXPORT_PATTERN = /^(create|make|build|init|get)(Better)?Auth$/;

/**
 * Stand-in for a factory dependency (`ConfigService`, Prisma client, mailer).
 * The CLI only needs the resulting options, so `get`/`getOrThrow` return the
 * given default or a placeholder and everything else returns another stub.
 */
function createDependencyStub(): unknown {
	const stub: unknown = new Proxy(() => {}, {
		get(_, prop) {
			if (prop === "then") return undefined;
			if (prop === Symbol.toPrimitive) return () => "";
			if (prop === "get" || prop === "getOrThrow") {
				return (key: string, fallback?: unknown) =>
					fallback ??
					(key.toLocaleLowerCase().includes("url")
						? "http://localhost:3000"
						: "placeholder");
			}
			return stub;
		},
		apply: () => stub,
		construct: () => stub as object,
	});
	return stub;
}

/** Calls an auth factory with one stub per declared parameter. */
function instantiateAuthFactory(factory: AuthFactory) {
	const args = Array.from({ length: factory.length }, createDependencyStub);
	try {
		return factory(...args);
	} catch (error) {
		console.error(error);
		throw new BetterAuthError(
			`Couldn't create your auth instance from the exported factory function "${factory.name || "default"}". The CLI calls it with placeholder arguments; if it needs real values, export a ready-made instance as \`auth\` instead.`,
		);
	}
}

/** A Better Auth instance carries its resolved `options`. */
const isAuthInstance = (value: unknown): boolean =>
	Boolean((value as { options?: unknown } | null)?.options);

/** Finds an exported factory such as `createAuth` on a module-like object. */
const findAuthFactory = (source: unknown): AuthFactory | undefined => {
	const exports = (source ?? {}) as Record<string, unknown>;
	const name = Object.keys(exports).find(
		(key) =>
			FACTORY_EXPORT_PATTERN.test(key) && typeof exports[key] === "function",
	);
	return name ? (exports[name] as AuthFactory) : undefined;
};

/**
 * Picks the auth instance from the loaded module, supporting `export const auth`,
 * `export default auth`, `export default { auth }`, and exported factories such
 * as `export const createAuth = (...) => betterAuth(...)`. Falls back to the raw
 * module as a defensive default.
 *
 * jiti's interop can expose the module itself as `default` when the file has no
 * default export, so candidates are checked by shape rather than presence.
 */
const resolveAuthModule = (mod: unknown): unknown => {
	const m = mod as { auth?: unknown; default?: { auth?: unknown } } | undefined;
	const resolved =
		[m?.auth, m?.default?.auth, m?.default].find(
			(it) => typeof it === "function" || isAuthInstance(it),
		) ??
		findAuthFactory(m) ??
		findAuthFactory(m?.default) ??
		mod;
	return typeof resolved === "function"
		? instantiateAuthFactory(resolved as AuthFactory)
		: resolved;
};

const isServerOnlyError = (e: unknown): boolean =>
	typeof e === "object" &&
	e !== null &&
	"message" in e &&
	typeof (e as { message: unknown }).message === "string" &&
	(e as { message: string }).message.includes(
		"This module cannot be imported from a Client Component module",
	);

/**
 * The first stack frame in the project outside node_modules, so a config that
 * throws can point at the user's own line.
 */
function findProjectFrame(error: unknown, cwd: string) {
	if (!(error instanceof Error)) return;
	const prefix = `${cwd}${path.sep}`;
	return error.stack
		?.split("\n")
		.map((line) => line.trim())
		.find(
			(line) =>
				line.startsWith("at ") &&
				line.includes(prefix) &&
				!line.split(prefix)[1]?.includes("node_modules"),
		)
		?.replace(prefix, "");
}

const SERVER_ONLY_HINT = `Please remove import 'server-only' from your auth config file temporarily. The CLI cannot resolve the configuration with it included. You can re-add it after running the CLI.`;

/** Strips a source extension so paths can be compared across TS and JS inputs. */
function withoutSourceExtension(filePath: string): string {
	const ext = path.extname(filePath);
	return SOURCE_EXTENSIONS_SET.has(ext)
		? filePath.slice(0, -ext.length)
		: filePath;
}

/**
 * Detects a first-run config import of the exact schema file being generated.
 * Only relative imports are eligible, so unrelated packages and missing files
 * continue to fail normally.
 *
 * @see https://github.com/better-auth/better-auth/issues/10136
 */
function resolvesMissingOutputModule(
	error: unknown,
	configFilePath: string,
	resolvedOutputPath: string,
): boolean {
	if (
		!error ||
		typeof error !== "object" ||
		(error as { code?: unknown }).code !== "MODULE_NOT_FOUND"
	) {
		return false;
	}
	const message =
		"message" in error && typeof error.message === "string"
			? error.message
			: "";
	const match = message.match(/Cannot find module ['"](\.\.?\/[^'"]+)['"]/);
	const specifier = match?.[1];
	if (!specifier) return false;

	const requireStack =
		"requireStack" in error && Array.isArray(error.requireStack)
			? (error.requireStack as unknown[])
			: [];
	const importedFrom =
		typeof requireStack[0] === "string" ? requireStack[0] : configFilePath;
	const resolvedImport = path.resolve(path.dirname(importedFrom), specifier);
	return (
		withoutSourceExtension(resolvedImport) ===
		withoutSourceExtension(resolvedOutputPath)
	);
}

type ConfigInput = {
	cwd: string;
	configPath?: string;
	/** Schema output used to recover an exact first-run self-import. */
	outputPath?: string;
	shouldThrowOnError?: boolean;
};

type LoadedAuth = {
	options?: BetterAuthOptions;
	$context?: Promise<AuthContext>;
};

async function getLoadedConfig({
	cwd,
	configPath,
	outputPath,
	shouldThrowOnError = false,
}: ConfigInput): Promise<LoadedAuth | null> {
	const fail = (message: string, error?: unknown): never => {
		if (shouldThrowOnError)
			throw error instanceof Error ? error : new Error(message);
		const frame = findProjectFrame(error, cwd);
		console.error(
			[
				message,
				error instanceof Error ? error.message : error,
				frame && `  ${frame}`,
			]
				.filter(Boolean)
				.join("\n"),
		);
		process.exit(1);
	};
	const failToLoad = (file: string, error: unknown) =>
		isServerOnlyError(error)
			? fail(SERVER_ONLY_HINT)
			: fail(`Couldn't load your auth config in ${file}.`, error);

	const resolvedOutputPath = outputPath
		? path.resolve(cwd, outputPath)
		: undefined;
	const load = async (configFile: string) => {
		const loadOnce = () =>
			loadConfig<LoadedAuth>({
				configFile,
				dotenv: { fileName: [".env", ".env.local"] },
				jitiOptions: jitiOptions(cwd),
				resolveModule: resolveAuthModule,
				cwd,
			});
		try {
			return await loadOnce();
		} catch (error) {
			const resolvedConfigPath = path.isAbsolute(configFile)
				? configFile
				: path.resolve(cwd, configFile);
			if (
				!resolvedOutputPath ||
				existsSync(resolvedOutputPath) ||
				!resolvesMissingOutputModule(
					error,
					resolvedConfigPath,
					resolvedOutputPath,
				)
			) {
				throw error;
			}

			await fs.promises.mkdir(path.dirname(resolvedOutputPath), {
				recursive: true,
			});
			await fs.promises.writeFile(resolvedOutputPath, "");
			try {
				return await loadOnce();
			} catch (retryError) {
				await fs.promises
					.rm(resolvedOutputPath, { force: true })
					.catch(() => {});
				throw retryError;
			}
		}
	};

	try {
		if (configPath) {
			// If the configPath is a file, use it as is, as it means the path wasn't relative.
			const resolvedPath = existsSync(configPath)
				? configPath
				: path.resolve(cwd, configPath);
			// c12 resolves a path without an extension, so only it knows whether the file exists.
			const { config, _configFile } = await load(resolvedPath).catch((error) =>
				failToLoad(resolvedPath, error),
			);
			if (!_configFile) {
				return fail(`Couldn't find the config file ${resolvedPath}.`);
			}
			const options = config?.options;
			if (!options) {
				return fail(
					`Couldn't read your auth config in ${resolvedPath}. Make sure to default export your auth instance, export it as a variable named auth, or export a factory function such as createAuth.`,
				);
			}
			return config;
		}

		for (const possiblePath of possiblePaths) {
			let config: LoadedAuth;
			try {
				({ config } = await load(possiblePath));
			} catch (e) {
				return failToLoad(possiblePath, e);
			}
			// c12 returns `{}` when no file was found at this path; keep searching.
			if (Object.keys(config).length === 0) continue;
			if (!config.options) {
				return fail(
					"Couldn't read your auth config. Make sure to default export your auth instance, export it as a variable named auth, or export a factory function such as createAuth.",
				);
			}
			return config;
		}
		return null;
	} catch (e) {
		if (isServerOnlyError(e)) return fail(SERVER_ONLY_HINT);
		return fail("Couldn't read your auth config.", e);
	}
}

export async function getConfig(input: ConfigInput) {
	return (await getLoadedConfig(input))?.options ?? null;
}

export async function getAuth(input: ConfigInput) {
	const auth = await getLoadedConfig(input);
	if (!auth) return null;
	if (!auth.$context) {
		throw new Error("The auth config must export a Better Auth instance.");
	}
	return { options: auth.options, $context: auth.$context };
}
