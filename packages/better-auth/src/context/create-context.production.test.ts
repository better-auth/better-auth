import type { BetterAuthOptions } from "@better-auth/core";
import { afterAll, expect, it, vi } from "vitest";

vi.hoisted(() => {
	vi.stubEnv("NODE_ENV", "production");
	vi.stubEnv("TEST", "1");
});

import { getAdapter } from "../db/adapter-kysely";
import { DEFAULT_SECRET } from "../utils/constants";
import { createAuthContext } from "./create-context";

afterAll(() => vi.unstubAllEnvs());

const secret = "prod-config-test-secret-0123456789-abcdefghijk";

async function init(overrides: Partial<BetterAuthOptions> = {}) {
	const options: BetterAuthOptions = {
		baseURL: "https://example.test",
		secret,
		...overrides,
	};
	return createAuthContext(await getAdapter(options), options, () => "memory");
}

it("keeps origin validation enabled in production", async () => {
	const ctx = await init({ secrets: [{ version: 2, value: secret }] });
	expect(ctx.skipOriginCheck).toBe(false);
});

it("rejects the built-in secret in production", async () => {
	await expect(init({ secret: DEFAULT_SECRET })).rejects.toThrow(
		"default secret",
	);
});

it.each([0, 1])(
	"rejects the built-in secret at key index %s",
	async (index) => {
		const secrets = [
			{ version: 2, value: secret },
			{ version: 1, value: secret },
		];
		secrets[index]!.value = DEFAULT_SECRET;
		await expect(init({ secrets })).rejects.toThrow("default secret");
	},
);

it("rejects an explicitly configured built-in legacy secret with versioned keys", async () => {
	await expect(
		init({ secret: DEFAULT_SECRET, secrets: [{ version: 2, value: secret }] }),
	).rejects.toThrow("default secret");
});

it("enables default rate limiting from Workerd global NODE_ENV binding when process.env.NODE_ENV is unset", async () => {
	const { NODE_ENV: _, ...envWithoutNodeEnv } = process.env;
	vi.stubGlobal("process", { ...process, env: envWithoutNodeEnv });
	vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
	vi.stubGlobal("NODE_ENV", "production");
	try {
		vi.resetModules();
		const { createAuthContext: createFreshAuthContext } = await import(
			"./create-context"
		);
		const options: BetterAuthOptions = {
			baseURL: "https://example.test",
			secret,
		};
		const ctx = await createFreshAuthContext(
			await getAdapter(options),
			options,
			() => "memory",
		);
		expect(ctx.rateLimit.enabled).toBe(true);
	} finally {
		vi.unstubAllGlobals();
		vi.resetModules();
	}
});
