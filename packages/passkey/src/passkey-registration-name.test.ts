import type {
	PublicKeyCredentialCreationOptionsJSON,
	PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";
import { getTestInstance } from "better-auth/test";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { createAuthenticator } from "../test/webauthn";
import { passkey } from ".";
import { passkeyClient } from "./client";

const browserMocks = vi.hoisted(() => ({
	startRegistration: vi.fn(),
	startAuthentication: vi.fn(),
}));

vi.mock("@simplewebauthn/browser", async () => {
	const actual = await vi.importActual<
		typeof import("@simplewebauthn/browser")
	>("@simplewebauthn/browser");
	return {
		...actual,
		startRegistration: browserMocks.startRegistration,
		startAuthentication: browserMocks.startAuthentication,
	};
});

const ORIGIN = "http://localhost:3000";

async function setup(passkeyOptions?: Parameters<typeof passkey>[0]) {
	const instance = await getTestInstance(
		{
			baseURL: ORIGIN,
			plugins: [passkey(passkeyOptions)],
		},
		{
			clientOptions: {
				plugins: [passkeyClient()],
			},
		},
	);

	const cookies = new Headers();
	const saveCookies = instance.cookieSetter(cookies);
	const handle = instance.auth.handler;
	instance.auth.handler = async (request) => {
		request.headers.set("origin", ORIGIN);
		request.headers.set("cookie", cookies.get("cookie") ?? "");
		const response = await handle(request);
		saveCookies({ response });
		return response;
	};

	const authenticator = await createAuthenticator("localhost");

	browserMocks.startRegistration.mockImplementation(
		async ({
			optionsJSON,
		}: {
			optionsJSON: PublicKeyCredentialCreationOptionsJSON;
		}) => {
			return authenticator.register(optionsJSON.challenge, {
				origin: ORIGIN,
				userVerified: true,
			});
		},
	);

	browserMocks.startAuthentication.mockImplementation(
		async ({
			optionsJSON,
		}: {
			optionsJSON: PublicKeyCredentialRequestOptionsJSON;
		}) =>
			authenticator.assert(optionsJSON.challenge, {
				origin: ORIGIN,
				userVerified: true,
			}),
	);

	return instance;
}

/**
 * @see https://github.com/better-auth/better-auth/issues/12859
 */
describe("passkey account name and label", () => {
	afterEach(() => {
		browserMocks.startRegistration.mockReset();
		browserMocks.startAuthentication.mockReset();
	});

	it.each([
		{ input: { name: "Work account" }, stored: "Work account" },
		{ input: { label: "Laptop" }, stored: "Laptop" },
		{ input: { name: "Work account", label: "Laptop" }, stored: "Laptop" },
		{ input: undefined, stored: undefined },
	])("registers and signs in with $input", async ({ input, stored }) => {
		const { client, testUser } = await setup();
		type Options = NonNullable<Parameters<typeof client.passkey.addPasskey>[0]>;
		expectTypeOf<Options["name"]>().toEqualTypeOf<string | undefined>();
		expectTypeOf<Options["label"]>().toEqualTypeOf<string | undefined>();
		const signedIn = await client.signIn.email(testUser);
		expect(signedIn.error).toBeNull();

		const registered = await client.passkey.addPasskey(input);
		expect(registered.error).toBeNull();
		expect(
			browserMocks.startRegistration.mock.calls[0]?.[0].optionsJSON.user.name,
		).toBe(input?.name ?? testUser.email);
		const listed = await client.passkey.listUserPasskeys();
		expect(listed.data).toHaveLength(1);
		expect(listed.data?.[0]?.name ?? undefined).toBe(stored);

		await client.signOut();
		const result = await client.signIn.passkey();
		expect(result.data?.user.id).toBe(signedIn.data?.user.id);
	});

	it("uses the server label when the client supplies an empty label", async () => {
		const { client, testUser } = await setup({
			registration: {
				afterVerification: async () => ({ name: "Server label" }),
			},
		});
		await client.signIn.email(testUser);
		const registered = await client.passkey.addPasskey({
			name: "Work",
			label: "",
		});
		expect(registered.data?.name).toBe("Server label");
	});

	it.each([undefined, "Primary passkey"])(
		"keeps the resolved account name in passkey-first registration with label %s",
		async (label) => {
			const { client } = await setup({
				registration: {
					requireSession: false,
					resolveUser: async ({ context }) => ({
						id: "pending-user",
						name: `resolved-${context}@example.com`,
					}),
					afterVerification: async ({ ctx, user }) => {
						const created = await ctx.context.internalAdapter.createUser(
							{
								email: user.name,
								name: "Resolved User",
							},
							{ method: "test" },
						);
						return { userId: created.id };
					},
				},
			});
			const registered = await client.passkey.addPasskey({
				label,
				context: "signup",
				createSession: true,
			});
			expect(registered.error).toBeNull();
			expect(
				browserMocks.startRegistration.mock.calls[0]?.[0].optionsJSON.user.name,
			).toBe("resolved-signup@example.com");
			expect(registered.data?.name ?? undefined).toBe(label);
			expect(registered.data?.session).toBeDefined();
		},
	);
});
