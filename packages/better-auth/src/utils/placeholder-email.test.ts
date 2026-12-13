import { createPlaceholderEmail } from "@better-auth/core/utils/email";
import { describe, expect, it } from "vitest";
import { isPlaceholderEmail } from "./placeholder-email";

/**
 * @see https://www.rfc-editor.org/rfc/rfc2606.html#section-2
 * @see https://www.rfc-editor.org/rfc/rfc6761.html#section-6.4
 */
describe("isPlaceholderEmail", () => {
	it("matches emails produced by createPlaceholderEmail", () => {
		expect(
			isPlaceholderEmail(
				createPlaceholderEmail({
					identifier: "account-id",
					namespace: "siwe",
				}),
			),
		).toBe(true);
	});

	it.each([
		["user@placeholder.invalid", true],
		["123@roblox.placeholder.invalid", true],
		["user@A.B.PLACEHOLDER.INVALID", true],
		["user@siwe.placeholder.invalid.", true],
		['"a@b"@discord.placeholder.invalid', true],
		["user@notplaceholder.invalid", false],
		["user@placeholder.invalid.example.com", false],
		["user@example.invalid", false],
		["user@example.com", false],
		["placeholder.invalid", false],
	] as const)("classifies %s as %s", (email, expected) => {
		expect(isPlaceholderEmail(email)).toBe(expected);
	});
});
