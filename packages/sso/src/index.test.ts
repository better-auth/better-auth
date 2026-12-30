import { describe, expect, it, vi } from "vitest";

const loadTldts = vi.hoisted(() => vi.fn());

vi.mock("tldts", async (importOriginal) => {
	loadTldts();
	return importOriginal();
});

/**
 * @see https://github.com/better-auth/better-auth/issues/13725
 */
describe("package import", () => {
	it("should parse provider domains without loading the public suffix list", async () => {
		await import("./index");
		const { parseProviderDomains } = await import("./utils");

		expect(parseProviderDomains("https://auth.example.co.uk:8080/a")).toEqual([
			"auth.example.co.uk",
		]);
		expect(loadTldts).not.toHaveBeenCalled();
	});
});
