import { describe, expect, it } from "vitest";
import { initGetModelName } from "../adapter/get-model-name";
import { getAuthTables } from "../get-tables";

const schema = getAuthTables({
	plugins: [
		{
			id: "jwt",
			schema: {
				jwks: {
					fields: {
						publicKey: { type: "string" },
					},
				},
			},
		},
	],
});

describe("initGetModelName", () => {
	it("appends s to singular model names when usePlural is enabled", () => {
		const getModelName = initGetModelName({ schema, usePlural: true });

		expect(getModelName("user")).toBe("users");
		expect(getModelName("session")).toBe("sessions");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10930
	 */
	it("does not double the s on an already plural model name", () => {
		const getModelName = initGetModelName({ schema, usePlural: true });

		expect(getModelName("jwks")).toBe("jwks");
	});

	it("keeps model names unchanged when usePlural is disabled", () => {
		const getModelName = initGetModelName({ schema, usePlural: false });

		expect(getModelName("user")).toBe("user");
		expect(getModelName("jwks")).toBe("jwks");
	});

	it("does not double the s on a custom model name", () => {
		const getModelName = initGetModelName({
			schema: getAuthTables({ user: { modelName: "members" } }),
			usePlural: true,
		});

		expect(getModelName("user")).toBe("members");
	});
});
