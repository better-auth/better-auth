/// <reference types="node" />
/// <reference types="bun" />
//https://github.com/unjs/std-env/blob/main/src/env.ts

import { isBun, isDeno, isWorkerd } from "./runtime";

export type EnvObject = Record<string, string | undefined>;

const _envShim: EnvObject = Object.create(null);
const runtime = globalThis as typeof globalThis & {
	Deno?: {
		env: { toObject(): EnvObject; get(key: string): string | undefined };
	};
	__env__?: EnvObject;
	NODE_ENV?: unknown;
};

function getDenoEnv() {
	try {
		return runtime.Deno?.env.toObject();
	} catch {
		// Deno can deny environment access.
		return undefined;
	}
}

function _getEnv(useShim?: boolean): EnvObject {
	return (
		runtime.process?.env ??
		getDenoEnv() ??
		runtime.Bun?.env ??
		runtime.__env__ ??
		(!useShim && isWorkerd() ? (runtime as unknown as EnvObject) : _envShim)
	);
}

export const env = new Proxy<EnvObject>(_envShim, {
	get(_, prop) {
		const env = _getEnv();
		const value = env[prop as string] ?? _envShim[prop as string];
		return typeof value === "string" ? value : undefined;
	},
	has(_, prop) {
		const env = _getEnv();
		return prop in env || prop in _envShim;
	},
	set(_, prop, value) {
		const env = _getEnv(true);
		env[prop as string] = value;
		return true;
	},
	deleteProperty(_, prop) {
		if (!prop) {
			return false;
		}
		const env = _getEnv(true);
		delete env[prop as string];
		return true;
	},
	ownKeys() {
		const env = _getEnv(true);
		return Object.keys(env);
	},
});

function resolveNodeEnv(): string | undefined {
	try {
		// Keep the literal access so bundlers can replace it without a process shim.
		const value = process.env.NODE_ENV;
		if (typeof value === "string") {
			return value;
		}
	} catch {
		// Some runtimes omit process or restrict environment access.
	}

	let denoMode: string | undefined;
	try {
		denoMode = runtime.Deno?.env.get("NODE_ENV");
	} catch {
		// Continue to the other runtime sources if Deno denies access.
	}

	for (const value of [
		denoMode,
		runtime.Bun?.env.NODE_ENV,
		runtime.__env__?.NODE_ENV,
		isWorkerd() ? runtime.NODE_ENV : undefined,
		_envShim.NODE_ENV,
	]) {
		if (typeof value === "string") {
			return value;
		}
	}
	return undefined;
}

export const nodeENV: string = resolveNodeEnv() ?? "";

/** Detect if `NODE_ENV` environment variable is `production` */
export const isProduction = nodeENV === "production";

/** Detect if `NODE_ENV` environment variable is `dev` or `development` */
export const isDevelopment = () =>
	nodeENV === "dev" || nodeENV === "development";

/** Detect if `NODE_ENV` environment variable is `test` */
export const isTest = () => nodeENV === "test";

/**
 * Get environment variable with fallback
 */
export function getEnvVar<Fallback extends string>(
	key: string,
	fallback?: Fallback,
): Fallback extends string ? string : string | undefined {
	if (typeof process !== "undefined" && process.env) {
		return process.env[key] ?? (fallback as any);
	}

	if (isDeno()) {
		// @ts-expect-error deno
		return Deno.env.get(key) ?? (fallback as string);
	}

	// Handle Bun
	if (isBun()) {
		return Bun.env[key] ?? (fallback as string);
	}

	return fallback as any;
}

/**
 * Get boolean environment variable
 */
export function getBooleanEnvVar(key: string, fallback = true): boolean {
	const value = getEnvVar(key);
	if (!value) return fallback;
	return value !== "0" && value.toLowerCase() !== "false" && value !== "";
}

/**
 * Common environment variables used in Better Auth
 */
export const ENV = Object.freeze({
	get BETTER_AUTH_SECRET() {
		return getEnvVar("BETTER_AUTH_SECRET");
	},
	get AUTH_SECRET() {
		return getEnvVar("AUTH_SECRET");
	},
	get BETTER_AUTH_TELEMETRY() {
		return getEnvVar("BETTER_AUTH_TELEMETRY");
	},
	get BETTER_AUTH_TELEMETRY_ID() {
		return getEnvVar("BETTER_AUTH_TELEMETRY_ID");
	},
	get NODE_ENV() {
		return resolveNodeEnv() ?? "development";
	},
	get PACKAGE_VERSION() {
		return getEnvVar("PACKAGE_VERSION", "0.0.0");
	},
	get BETTER_AUTH_TELEMETRY_ENDPOINT(): string | undefined {
		return getEnvVar(
			"BETTER_AUTH_TELEMETRY_ENDPOINT",
			import.meta.env.BETTER_AUTH_TELEMETRY_ENDPOINT,
		);
	},
});
