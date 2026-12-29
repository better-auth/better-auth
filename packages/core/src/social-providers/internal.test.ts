import { describe, expect, it } from "vitest";
import { socialProviders } from "./index";
import { socialProviderList, socialProviderLoaders } from "./internal";

/**
 * @see https://github.com/better-auth/better-auth/issues/10503
 */
describe("socialProviderLoaders", () => {
	it("lists the same providers, in the same order, as socialProviders", () => {
		expect(Object.keys(socialProviderLoaders)).toEqual(
			Object.keys(socialProviders),
		);
		expect(socialProviderList).toEqual(Object.keys(socialProviders));
	});

	it("loads the same factory as socialProviders for every provider", async () => {
		for (const id of socialProviderList) {
			expect(await socialProviderLoaders[id]()).toBe(socialProviders[id]);
		}
	});
});
