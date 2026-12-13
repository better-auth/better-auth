import { logger } from "@better-auth/core/env";
import type { OAuthProvider } from "@better-auth/core/oauth2";
import { describe, expect, it, vi } from "vitest";
import {
	resolveOAuthAccountKey,
	resolveOAuthAccountKeyForAPI,
} from "./account-key";

function createProvider(
	overrides: Partial<OAuthProvider<Record<string, unknown>>> = {},
): OAuthProvider<Record<string, unknown>> {
	return {
		id: "company-oauth",
		name: "Company OAuth",
		accountSubject: ({ profile }) => String(profile.subject),
		createAuthorizationURL: vi.fn(),
		validateAuthorizationCode: vi.fn(),
		getUserInfo: vi.fn(),
		...overrides,
	};
}

const tokens = { accessToken: "access-token" };
const result = {
	data: { subject: "provider-subject", tenant: "acme" },
};

describe("resolveOAuthAccountKey", () => {
	it("keys the account by the provider id and the provider subject", async () => {
		await expect(
			resolveOAuthAccountKey(createProvider(), tokens, result.data),
		).resolves.toEqual({
			providerId: "company-oauth",
			accountId: "provider-subject",
		});
	});

	it.each([
		["provider-subject", "provider-subject"],
		[0, "0"],
		[-0, "0"],
		[42, "42"],
		[Number.MAX_SAFE_INTEGER, String(Number.MAX_SAFE_INTEGER)],
		[Number.MIN_SAFE_INTEGER, String(Number.MIN_SAFE_INTEGER)],
	] as const)(
		"normalizes the account subject resolved from provider data %j",
		async (accountSubject, accountId) => {
			await expect(
				resolveOAuthAccountKey(
					createProvider({ accountSubject: () => accountSubject }),
					tokens,
					result.data,
				),
			).resolves.toEqual({
				providerId: "company-oauth",
				accountId,
			});
		},
	);

	it("keeps provider aliases as separate account keys", async () => {
		const web = createProvider({ id: "company-web" });
		const mobile = createProvider({ id: "company-mobile" });

		await expect(
			resolveOAuthAccountKey(web, tokens, result.data),
		).resolves.not.toEqual(
			await resolveOAuthAccountKey(mobile, tokens, result.data),
		);
	});

	/**
	 * @see https://tc39.es/ecma262/#sec-number.issafeinteger
	 */
	it.each([
		"",
		"   ",
		"undefined",
		"null",
		Number.NaN,
		Infinity,
		-Infinity,
		Number.MAX_SAFE_INTEGER + 1,
		Number.MIN_SAFE_INTEGER - 1,
		1.5,
		true as unknown as string,
		{} as unknown as string,
		[] as unknown as string,
		null as unknown as string,
		undefined as unknown as string,
	])("rejects the invalid account subject %j", async (accountSubject) => {
		await expect(
			resolveOAuthAccountKey(
				createProvider({ accountSubject: () => accountSubject }),
				tokens,
				result.data,
			),
		).rejects.toThrow("OAUTH_ACCOUNT_SUBJECT_INVALID");
	});

	/**
	 * @see https://tc39.es/ecma262/#sec-number.issafeinteger
	 */
	it("logs operator guidance and fails closed for unsafe numeric subjects", async () => {
		const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
		try {
			await expect(
				resolveOAuthAccountKey(
					createProvider({ accountSubject: () => Number.MAX_SAFE_INTEGER + 1 }),
					tokens,
					result.data,
				),
			).rejects.toThrow("OAUTH_ACCOUNT_SUBJECT_INVALID");

			expect(errorSpy).toHaveBeenCalledWith(
				expect.stringContaining("string subject"),
				{ providerId: "company-oauth" },
			);

			errorSpy.mockClear();
			await expect(
				resolveOAuthAccountKeyForAPI(
					createProvider({ accountSubject: () => Number.MAX_SAFE_INTEGER + 1 }),
					tokens,
					result.data,
				),
			).rejects.toMatchObject({
				status: "UNAUTHORIZED",
				body: { code: "FAILED_TO_GET_USER_INFO" },
			});
			expect(errorSpy).toHaveBeenCalledTimes(1);
			expect(errorSpy).toHaveBeenCalledWith(
				expect.stringContaining("string subject"),
				{ providerId: "company-oauth" },
			);
		} finally {
			errorSpy.mockRestore();
		}
	});

	it("preserves subject rejection when the configured logger throws", async () => {
		const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {
			throw new Error("logger sink failure");
		});
		try {
			await expect(
				resolveOAuthAccountKey(
					createProvider({ accountSubject: () => Number.MAX_SAFE_INTEGER + 1 }),
					tokens,
					result.data,
				),
			).rejects.toThrow("OAUTH_ACCOUNT_SUBJECT_INVALID");

			await expect(
				resolveOAuthAccountKeyForAPI(
					createProvider({ accountSubject: () => Number.MAX_SAFE_INTEGER + 1 }),
					tokens,
					result.data,
				),
			).rejects.toMatchObject({
				status: "UNAUTHORIZED",
				body: { code: "FAILED_TO_GET_USER_INFO" },
			});
		} finally {
			errorSpy.mockRestore();
		}
	});

	it("does not expose mapped local-user fields to account-key resolvers", async () => {
		const accountSubject = vi.fn(({ profile }) => String(profile.subject));

		await resolveOAuthAccountKey(
			createProvider({ accountSubject }),
			tokens,
			result.data,
		);

		expect(accountSubject).toHaveBeenCalledWith({
			tokens,
			profile: result.data,
		});
		expect(accountSubject.mock.calls[0]?.[0]).not.toHaveProperty("user");
	});
});
