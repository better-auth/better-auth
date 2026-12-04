import { describe, expect, it } from "vitest";
import { getTestInstance } from "../test-utils/test-instance";

describe("generateState", () => {
	it("reports a failed verification write as `Unable to create verification`", async () => {
		const { auth } = await getTestInstance({
			socialProviders: {
				google: {
					clientId: "test",
					clientSecret: "test",
				},
			},
			databaseHooks: {
				verification: {
					create: {
						async before() {
							throw new Error("verification write failed");
						},
					},
				},
			},
		});

		const res = await auth.api.signInSocial({
			body: { provider: "google", callbackURL: "/callback" },
			asResponse: true,
		});

		expect(res.status).toBe(500);
		expect((await res.json()).message).toBe("Unable to create verification");
	});
});
