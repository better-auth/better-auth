import { describe, expect, it } from "vitest";
import { normalizeSiweDomain, parseSiweMessage } from "./parse-message";

const address = "0x000000000000000000000000000000000000dEaD";

function siweMessage(statement?: string) {
	return [
		"example.com wants you to sign in with your Ethereum account:",
		address,
		"",
		...(statement === undefined ? [] : [statement, ""]),
		"URI: https://example.com",
		"Version: 1",
		"Chain ID: 1",
		"Nonce: A1b2C3d4E5f6G7h8J",
		"Issued At: 2024-01-01T00:00:00.000Z",
	].join("\n");
}

describe("parseSiweMessage", () => {
	it("parses the fields of a message without a statement", () => {
		expect(parseSiweMessage(siweMessage())).toEqual({
			domain: "example.com",
			address,
			uri: "https://example.com",
			version: "1",
			chainId: 1,
			nonce: "A1b2C3d4E5f6G7h8J",
			issuedAt: "2024-01-01T00:00:00.000Z",
		});
	});

	it("parses the fields that follow a statement", () => {
		const parsed = parseSiweMessage(siweMessage("Sign in."));
		expect(parsed.nonce).toBe("A1b2C3d4E5f6G7h8J");
		expect(parsed.chainId).toBe(1);
	});

	it("does not read fields out of the statement", () => {
		const parsed = parseSiweMessage(
			[
				"example.com wants you to sign in with your Ethereum account:",
				address,
				"",
				"Nonce: InjectedNonce1234",
				"",
				"URI: https://example.com",
				"Version: 1",
				"Chain ID: 1",
				"Issued At: 2024-01-01T00:00:00.000Z",
			].join("\n"),
		);
		expect(parsed.nonce).toBeUndefined();
		expect(parsed.chainId).toBe(1);
	});

	it("keeps the suffix field when the statement repeats it", () => {
		const parsed = parseSiweMessage(
			siweMessage("Sign in.\nChain ID: 999\nNonce: InjectedNonce1234"),
		);
		expect(parsed.chainId).toBe(1);
		expect(parsed.nonce).toBe("A1b2C3d4E5f6G7h8J");
	});

	it("keeps the fields after a multi-paragraph statement", () => {
		const parsed = parseSiweMessage(
			siweMessage("First paragraph.\n\nSecond paragraph."),
		);
		expect(parsed.nonce).toBe("A1b2C3d4E5f6G7h8J");
	});

	it("ignores a statement followed by an empty field block", () => {
		const message = siweMessage("Chain ID: 1").split("URI:")[0]!;
		expect(parseSiweMessage(message)).toEqual({
			domain: "example.com",
			address,
		});
	});

	it("parses CRLF messages with a trailing newline", () => {
		const message = siweMessage("Sign in.").replaceAll("\n", "\r\n");
		const parsed = parseSiweMessage(message + "\r\n");
		expect(parsed.nonce).toBe("A1b2C3d4E5f6G7h8J");
	});
});

describe("normalizeSiweDomain", () => {
	it("strips the scheme and path and lowercases the authority", () => {
		expect(normalizeSiweDomain("HTTPS://Example.COM:8443/login")).toBe(
			"example.com:8443",
		);
	});
});
