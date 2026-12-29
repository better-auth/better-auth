import { describe, expect, it } from "vitest";
import { getOAuth2Tokens, parseStringBoolean } from "./utils";

describe("parseStringBoolean", () => {
	it("reads booleans and their exact string forms", () => {
		expect(parseStringBoolean(true)).toBe(true);
		expect(parseStringBoolean("true")).toBe(true);
		expect(parseStringBoolean(false)).toBe(false);
		expect(parseStringBoolean("false")).toBe(false);
	});

	it("returns undefined for every other value", () => {
		for (const value of [
			"False",
			"TRUE",
			"0",
			"1",
			0,
			1,
			"",
			" ",
			undefined,
			null,
			{},
			[],
			["true"],
		]) {
			expect(parseStringBoolean(value)).toBeUndefined();
		}
	});
});

describe("getOAuth2Tokens", () => {
	/**
	 * @see https://datatracker.ietf.org/doc/html/rfc6749#section-5.1
	 */
	it("records an access token that expires immediately", () => {
		const before = Date.now();
		const tokens = getOAuth2Tokens({
			access_token: "access-token",
			expires_in: 0,
			refresh_token_expires_in: 0,
		});
		expect(tokens.accessTokenExpiresAt).toBeInstanceOf(Date);
		expect(tokens.accessTokenExpiresAt!.getTime()).toBeGreaterThanOrEqual(
			before,
		);
		expect(tokens.accessTokenExpiresAt!.getTime()).toBeLessThanOrEqual(
			Date.now(),
		);
		expect(tokens.refreshTokenExpiresAt).toBeInstanceOf(Date);
		expect(tokens.refreshTokenExpiresAt!.getTime()).toBeGreaterThanOrEqual(
			before,
		);
		expect(tokens.refreshTokenExpiresAt!.getTime()).toBeLessThanOrEqual(
			Date.now(),
		);
	});
});
