import { getTestInstance } from "better-auth/test";
import { describe, expect, it } from "vitest";
import type { Passkey } from ".";
import { passkey } from ".";

describe("passkey transports", () => {
	it("omits an empty stored transport list from authentication options", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [passkey()],
		});
		const { headers, user } = await signInWithTestUser();
		const context = await auth.$context;
		await context.adapter.create<Omit<Passkey, "id">, Passkey>({
			model: "passkey",
			data: {
				userId: user.id,
				publicKey: "mockPublicKey",
				name: "no transports",
				counter: 0,
				deviceType: "singleDevice",
				credentialID: "credential-without-transports",
				createdAt: new Date(),
				backedUp: false,
				transports: "",
			},
		});
		await context.adapter.create<Omit<Passkey, "id">, Passkey>({
			model: "passkey",
			data: {
				userId: user.id,
				publicKey: "mockPublicKey",
				name: "internal",
				counter: 0,
				deviceType: "singleDevice",
				credentialID: "credential-with-transports",
				createdAt: new Date(),
				backedUp: false,
				transports: "internal,hybrid",
			},
		});

		const options = await auth.api.generatePasskeyAuthenticationOptions({
			headers,
		});
		const credentials = options.allowCredentials ?? [];
		const empty = credentials.find(
			(credential) => credential.id === "credential-without-transports",
		);
		const listed = credentials.find(
			(credential) => credential.id === "credential-with-transports",
		);

		expect(empty).toBeDefined();
		expect(empty).not.toHaveProperty("transports");
		expect(listed?.transports).toEqual(["internal", "hybrid"]);
	});

	it("omits an empty stored transport list from registration excludeCredentials", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [passkey()],
		});
		const { headers, user } = await signInWithTestUser();
		const context = await auth.$context;
		await context.adapter.create<Omit<Passkey, "id">, Passkey>({
			model: "passkey",
			data: {
				userId: user.id,
				publicKey: "mockPublicKey",
				name: "no transports",
				counter: 0,
				deviceType: "singleDevice",
				credentialID: "credential-without-transports",
				createdAt: new Date(),
				backedUp: false,
				transports: "",
			},
		});
		await context.adapter.create<Omit<Passkey, "id">, Passkey>({
			model: "passkey",
			data: {
				userId: user.id,
				publicKey: "mockPublicKey",
				name: "internal",
				counter: 0,
				deviceType: "singleDevice",
				credentialID: "credential-with-transports",
				createdAt: new Date(),
				backedUp: false,
				transports: "internal,hybrid",
			},
		});

		const options = await auth.api.generatePasskeyRegistrationOptions({
			headers,
		});
		const credentials = options.excludeCredentials ?? [];
		const empty = credentials.find(
			(credential) => credential.id === "credential-without-transports",
		);
		const listed = credentials.find(
			(credential) => credential.id === "credential-with-transports",
		);

		expect(empty).toBeDefined();
		expect(empty).not.toHaveProperty("transports");
		expect(listed?.transports).toEqual(["internal", "hybrid"]);
	});
});
