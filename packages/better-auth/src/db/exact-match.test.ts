import type { DBAdapter } from "@better-auth/core/db/adapter";
import type { InternalLogger } from "@better-auth/core/env";
import { describe, expect, it, vi } from "vitest";
import type { Account } from "../types";
import { findExactAccountByKey, rowMatchesExactly } from "./exact-match";

function makeAccount(
	overrides: Partial<Account> &
		Pick<Account, "id" | "providerId" | "accountId">,
): Account {
	const now = new Date();
	return {
		userId: "user-1",
		createdAt: now,
		updatedAt: now,
		...overrides,
	};
}

describe("rowMatchesExactly", () => {
	it("returns true only for exact code-unit matches", () => {
		const row = {
			providerId: "github",
			accountId: "caf\u00e9",
		};
		expect(
			rowMatchesExactly(row, { providerId: "github", accountId: "caf\u00e9" }),
		).toBe(true);
		expect(
			rowMatchesExactly(row, { providerId: "GitHub", accountId: "caf\u00e9" }),
		).toBe(false);
		expect(
			rowMatchesExactly(row, {
				providerId: "github",
				accountId: "cafe\u0301", // NFD differs from NFC
			}),
		).toBe(false);
		expect(
			rowMatchesExactly(row, {
				providerId: "github",
				accountId: "caf\u00e9 ",
			}),
		).toBe(false);
		expect(rowMatchesExactly(null, { providerId: "github" })).toBe(false);
		expect(rowMatchesExactly(undefined, { providerId: "github" })).toBe(false);
	});
});

describe("findExactAccountByKey", () => {
	it("fails closed without looping when an adapter ignores offset on a full page", async () => {
		const repeatedPage = [
			makeAccount({ id: "acc-1", providerId: "oidc", accountId: "SUB" }),
			makeAccount({ id: "acc-2", providerId: "oidc", accountId: "sub" }),
		];
		const warn = vi.fn();
		const logger = { warn } as unknown as InternalLogger;
		const findMany = vi.fn(async () => repeatedPage);
		const adapter: Pick<DBAdapter, "findMany"> = {
			findMany: findMany as DBAdapter["findMany"],
		};

		await expect(
			findExactAccountByKey(
				adapter,
				{ providerId: "oidc", accountId: "sub" },
				{ logger, pageSize: 2, maxPages: 5 },
			),
		).rejects.toThrow(
			'Account key pagination stalled without advancing for provider "oidc".',
		);

		expect(findMany).toHaveBeenCalledTimes(2);
		expect(warn).toHaveBeenCalledTimes(1);
	});

	it("deduplicates numeric ids and fails closed when an adapter ignores offset", async () => {
		const repeatedPage = [
			makeAccount({
				id: 1 as unknown as string,
				providerId: "oidc",
				accountId: "SUB",
			}),
			makeAccount({
				id: 2 as unknown as string,
				providerId: "oidc",
				accountId: "sub",
			}),
		];
		const findMany = vi.fn(async () => repeatedPage);
		const adapter: Pick<DBAdapter, "findMany"> = {
			findMany: findMany as DBAdapter["findMany"],
		};

		await expect(
			findExactAccountByKey(
				adapter,
				{ providerId: "oidc", accountId: "sub" },
				{ pageSize: 2, maxPages: 5 },
			),
		).rejects.toThrow(
			'Account key pagination stalled without advancing for provider "oidc".',
		);

		expect(findMany).toHaveBeenCalledTimes(2);
	});

	it("throws when two exact matches appear on different pages", async () => {
		const pages = [
			[
				makeAccount({ id: "acc-1", providerId: "oidc", accountId: "SUB" }),
				makeAccount({ id: "acc-2", providerId: "oidc", accountId: "sub" }),
			],
			[
				makeAccount({ id: "acc-3", providerId: "oidc", accountId: "sub " }),
				makeAccount({ id: "acc-4", providerId: "oidc", accountId: "sub" }),
			],
		];
		const findMany = vi.fn(
			async ({ offset = 0, limit = 2 }: { offset?: number; limit?: number }) =>
				pages[Math.floor(offset / limit)] ?? [],
		);
		const adapter: Pick<DBAdapter, "findMany"> = {
			findMany: findMany as DBAdapter["findMany"],
		};

		await expect(
			findExactAccountByKey(
				adapter,
				{ providerId: "oidc", accountId: "sub" },
				{ pageSize: 2, maxPages: 5 },
			),
		).rejects.toThrow(
			'Multiple accounts match the same accountId for provider "oidc".',
		);
	});

	it("resolves cleanly when total candidates equal exactly maxPages * pageSize", async () => {
		const rows = [
			makeAccount({ id: "acc-1", providerId: "oidc", accountId: "SUB" }),
			makeAccount({ id: "acc-2", providerId: "oidc", accountId: "Sub" }),
			makeAccount({ id: "acc-3", providerId: "oidc", accountId: "sub " }),
			makeAccount({ id: "acc-4", providerId: "oidc", accountId: "sub" }),
		];
		const warn = vi.fn();
		const logger = { warn } as unknown as InternalLogger;
		const findMany = vi.fn(
			async ({ offset = 0, limit = 2 }: { offset?: number; limit?: number }) =>
				rows.slice(offset, offset + limit),
		);
		const adapter: Pick<DBAdapter, "findMany"> = {
			findMany: findMany as DBAdapter["findMany"],
		};

		const result = await findExactAccountByKey(
			adapter,
			{ providerId: "oidc", accountId: "sub" },
			{ logger, pageSize: 2, maxPages: 2 },
		);

		expect(result?.id).toBe("acc-4");
		expect(findMany).toHaveBeenCalledTimes(3); // 2 full pages + 1 empty probe
		expect(warn).not.toHaveBeenCalled();
	});

	it("fails closed with BetterAuthError and a warning when unseen candidates remain past the page cap", async () => {
		const warn = vi.fn();
		const logger = { warn } as unknown as InternalLogger;
		const findMany = vi.fn(
			async ({
				offset = 0,
				limit = 2,
			}: {
				offset?: number;
				limit?: number;
			}) => {
				return Array.from({ length: limit }, (_, index) => {
					const seq = offset + index;
					return makeAccount({
						id: `acc-${seq}`,
						providerId: "oidc",
						accountId: seq === 0 ? "sub" : "SUB",
					});
				});
			},
		);
		const adapter: Pick<DBAdapter, "findMany"> = {
			findMany: findMany as DBAdapter["findMany"],
		};

		await expect(
			findExactAccountByKey(
				adapter,
				{ providerId: "oidc", accountId: "sub" },
				{ logger, pageSize: 2, maxPages: 3 },
			),
		).rejects.toThrow(
			'Exceeded candidate account scan limit (3 pages) while resolving account key for provider "oidc".',
		);
		expect(findMany).toHaveBeenCalledTimes(4); // 3 full pages + 1 probe
		expect(warn).toHaveBeenCalledTimes(1);
	});
});
