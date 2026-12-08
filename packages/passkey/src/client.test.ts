import { WebAuthnError } from "@simplewebauthn/browser";
import { describe, expect, it, vi } from "vitest";
import { getPasskeyActions } from "./client";
import { PASSKEY_ERROR_CODES } from "./error-codes";

const mocks = vi.hoisted(() => ({
	startRegistration: vi.fn(),
	startAuthentication: vi.fn(),
}));

vi.mock("@simplewebauthn/browser", () => ({
	startRegistration: mocks.startRegistration,
	startAuthentication: mocks.startAuthentication,
	WebAuthnError: class WebAuthnError extends Error {
		code: string;
		constructor({
			code,
			message,
			cause,
		}: {
			code: string;
			message: string;
			cause?: Error;
		}) {
			super(message, { cause });
			this.code = code;
		}
	},
}));

const webAuthnError = (code: string, cause?: Error) =>
	new WebAuthnError({
		code,
		message: `WebAuthn failure: ${code}`,
		cause,
	} as never);

const domException = (name: string) => {
	const error = new Error(`${name} raised by the browser`);
	error.name = name;
	return error;
};

const createActions = (fetchMock: ReturnType<typeof vi.fn>) =>
	getPasskeyActions(fetchMock as never, {
		$listPasskeys: { set: vi.fn() } as never,
		$store: { notify: vi.fn() } as never,
	});

const createRegistrationActions = () =>
	createActions(
		vi.fn(async (path: string) =>
			path === "/passkey/generate-register-options"
				? {
						data: {
							challenge: "challenge",
							rp: { name: "Test", id: "example.com" },
							user: { id: "user", name: "user" },
							pubKeyCredParams: [],
						},
					}
				: { data: null },
		),
	);

const createAuthenticationActions = () =>
	createActions(
		vi.fn(async (path: string) =>
			path === "/passkey/generate-authenticate-options"
				? { data: { challenge: "challenge", rpId: "example.com" } }
				: { data: null },
		),
	);

describe("passkey client", () => {
	/**
	 * @see https://github.com/better-auth/better-auth/issues/10447
	 */
	describe("WebAuthn error mapping", () => {
		it.each([
			[
				"ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED",
				undefined,
				"PREVIOUSLY_REGISTERED",
			],
			["ERROR_CEREMONY_ABORTED", undefined, "REGISTRATION_CANCELLED"],
			[
				"ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY",
				"NotAllowedError",
				"REGISTRATION_CANCELLED",
			],
			[
				"ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY",
				"InvalidStateError",
				"PREVIOUSLY_REGISTERED",
			],
		] as const)(
			"maps registration %s (cause %s) to %s",
			async (code, cause, expected) => {
				mocks.startRegistration.mockRejectedValueOnce(
					webAuthnError(code, cause ? domException(cause) : undefined),
				);

				const result = await createRegistrationActions().passkey.addPasskey();

				expect(result).toMatchObject({
					data: null,
					error: {
						code: expected,
						message: PASSKEY_ERROR_CODES[expected].message,
						status: 400,
					},
				});
			},
		);

		it.each([
			["NotAllowedError", "REGISTRATION_CANCELLED"],
			["AbortError", "REGISTRATION_CANCELLED"],
			["InvalidStateError", "PREVIOUSLY_REGISTERED"],
		] as const)(
			"maps a raw %s DOMException during registration to %s",
			async (name, expected) => {
				mocks.startRegistration.mockRejectedValueOnce(domException(name));

				const result = await createRegistrationActions().passkey.addPasskey();

				expect(result).toMatchObject({ data: null, error: { code: expected } });
			},
		);

		it.each([
			["ERROR_CEREMONY_ABORTED", undefined],
			["ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY", "NotAllowedError"],
		] as const)(
			"maps authentication %s (cause %s) to AUTH_CANCELLED",
			async (code, cause) => {
				mocks.startAuthentication.mockRejectedValueOnce(
					webAuthnError(code, cause ? domException(cause) : undefined),
				);

				const result = await createAuthenticationActions().signIn.passkey();

				expect(result).toMatchObject({
					data: null,
					error: {
						code: "AUTH_CANCELLED",
						message: PASSKEY_ERROR_CODES.AUTH_CANCELLED.message,
					},
				});
			},
		);

		it("does not treat InvalidStateError as a duplicate during authentication", async () => {
			mocks.startAuthentication.mockRejectedValueOnce(
				domException("InvalidStateError"),
			);

			const result = await createAuthenticationActions().signIn.passkey();

			expect(result).toMatchObject({
				error: { code: "AUTH_CANCELLED" },
			});
		});

		it.each(["registration", "authentication"] as const)(
			"leaves unknown WebAuthn codes raw during %s",
			async (ceremony) => {
				const error = webAuthnError("ERROR_INVALID_RP_ID");
				const result =
					ceremony === "registration"
						? (mocks.startRegistration.mockRejectedValueOnce(error),
							await createRegistrationActions().passkey.addPasskey())
						: (mocks.startAuthentication.mockRejectedValueOnce(error),
							await createAuthenticationActions().signIn.passkey());

				expect(result).toMatchObject({
					data: null,
					error: {
						code: "ERROR_INVALID_RP_ID",
						message: "WebAuthn failure: ERROR_INVALID_RP_ID",
					},
				});
			},
		);
	});

	it("merges registration extensions and returns WebAuthn response", async () => {
		const fetchMock = vi.fn(async (path: string, options?: any) => {
			if (path === "/passkey/generate-register-options") {
				return {
					data: {
						challenge: "challenge",
						rp: { name: "Test", id: "example.com" },
						user: { id: "user", name: "user" },
						pubKeyCredParams: [],
						extensions: { credProps: true },
					},
				};
			}
			if (path === "/passkey/verify-registration") {
				return {
					data: {
						id: "passkey-id",
						userId: "user",
					},
				};
			}
			return { data: null };
		});
		const listPasskeys = { set: vi.fn() };
		const store = { notify: vi.fn() };
		const actions = getPasskeyActions(fetchMock as any, {
			$listPasskeys: listPasskeys as any,
			$store: store as any,
		});

		mocks.startRegistration.mockResolvedValue({
			clientExtensionResults: { credProps: true },
			response: {
				transports: ["internal"],
			},
		});

		const result = await actions.passkey.addPasskey({
			extensions: { hmacCreateSecret: true },
			returnWebAuthnResponse: true,
			context: "onboarding-context",
		});

		expect(fetchMock).toHaveBeenCalledWith(
			"/passkey/generate-register-options",
			expect.objectContaining({
				query: expect.objectContaining({
					context: "onboarding-context",
				}),
			}),
		);

		expect(mocks.startRegistration).toHaveBeenCalledWith(
			expect.objectContaining({
				optionsJSON: expect.objectContaining({
					extensions: {
						credProps: true,
						hmacCreateSecret: true,
					},
				}),
			}),
		);
		expect(
			"webauthn" in result && result.webauthn?.clientExtensionResults,
		).toEqual({
			credProps: true,
		});
	});

	it("merges authentication extensions and returns WebAuthn response", async () => {
		const fetchMock = vi.fn(async (path: string) => {
			if (path === "/passkey/generate-authenticate-options") {
				return {
					data: {
						challenge: "challenge",
						rpId: "example.com",
						allowCredentials: [],
						userVerification: "preferred",
						extensions: { credProps: true },
					},
				};
			}
			if (path === "/passkey/verify-authentication") {
				return {
					data: {
						session: { id: "session" },
						user: { id: "user" },
					},
				};
			}
			return { data: null };
		});
		const listPasskeys = { set: vi.fn() };
		const store = { notify: vi.fn() };
		const actions = getPasskeyActions(fetchMock as any, {
			$listPasskeys: listPasskeys as any,
			$store: store as any,
		});

		mocks.startAuthentication.mockResolvedValue({
			clientExtensionResults: { credProps: true },
		});

		const result = await actions.signIn.passkey({
			// hmacGetSecret is a valid WebAuthn extension but not in standard type definitions
			extensions: { hmacGetSecret: true } as Record<string, unknown>,
			returnWebAuthnResponse: true,
		});

		expect(mocks.startAuthentication).toHaveBeenCalledWith(
			expect.objectContaining({
				optionsJSON: expect.objectContaining({
					extensions: {
						credProps: true,
						hmacGetSecret: true,
					},
				}),
			}),
		);
		expect(
			"webauthn" in result && result.webauthn?.clientExtensionResults,
		).toEqual({
			credProps: true,
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9373
	 */
	it("returns an auth error without logging expected authentication ceremony failures", async () => {
		mocks.startAuthentication.mockRejectedValueOnce(
			new Error(
				"Resident credentials or empty 'allowCredentials' lists are not supported at this time.",
			),
		);
		const consoleError = vi
			.spyOn(console, "error")
			.mockImplementation(() => {});
		const fetchMock = vi.fn(async (path: string) => {
			if (path === "/passkey/generate-authenticate-options") {
				return {
					data: {
						challenge: "challenge",
						rpId: "example.com",
						allowCredentials: [],
						userVerification: "preferred",
					},
				};
			}
			if (path === "/passkey/verify-authentication") {
				throw new Error("verification should not run after ceremony failure");
			}
			return { data: null };
		});
		const listPasskeys = { set: vi.fn() };
		const store = { notify: vi.fn() };
		const actions = getPasskeyActions(fetchMock as any, {
			$listPasskeys: listPasskeys as any,
			$store: store as any,
		});

		try {
			const result = await actions.signIn.passkey({ autoFill: true });

			expect(result).toEqual({
				data: null,
				error: {
					code: "AUTH_CANCELLED",
					message: "Auth cancelled",
					status: 400,
					statusText: "BAD_REQUEST",
				},
			});
			expect(consoleError).not.toHaveBeenCalled();
			expect(fetchMock).not.toHaveBeenCalledWith(
				"/passkey/verify-authentication",
				expect.anything(),
			);
		} finally {
			consoleError.mockRestore();
		}
	});

	it("forwards createSession and notifies the session signal", async () => {
		const fetchMock = vi.fn(async (path: string) => {
			if (path === "/passkey/generate-register-options") {
				return {
					data: {
						challenge: "challenge",
						rp: { name: "Test", id: "example.com" },
						user: { id: "user", name: "user" },
						pubKeyCredParams: [],
					},
				};
			}
			if (path === "/passkey/verify-registration") {
				return {
					data: {
						id: "passkey-id",
						userId: "user",
						session: {
							id: "session-id",
							token: "session-token",
						},
						user: {
							id: "user",
						},
					},
				};
			}
			return { data: null };
		});
		const listPasskeys = { set: vi.fn() };
		const store = { notify: vi.fn() };
		const actions = getPasskeyActions(fetchMock as any, {
			$listPasskeys: listPasskeys as any,
			$store: store as any,
		});

		mocks.startRegistration.mockResolvedValue({
			clientExtensionResults: {},
			response: {
				transports: ["internal"],
			},
		});

		await actions.passkey.addPasskey({
			createSession: true,
		});

		expect(fetchMock).toHaveBeenCalledWith(
			"/passkey/verify-registration",
			expect.objectContaining({
				body: expect.objectContaining({
					createSession: true,
				}),
			}),
		);
		expect(listPasskeys.set).toHaveBeenCalled();
		expect(store.notify).toHaveBeenCalledWith("$sessionSignal");
	});

	it("does not notify the session signal when registration does not return a session", async () => {
		const fetchMock = vi.fn(async (path: string) => {
			if (path === "/passkey/generate-register-options") {
				return {
					data: {
						challenge: "challenge",
						rp: { name: "Test", id: "example.com" },
						user: { id: "user", name: "user" },
						pubKeyCredParams: [],
					},
				};
			}
			if (path === "/passkey/verify-registration") {
				return {
					data: {
						id: "passkey-id",
						userId: "user",
					},
				};
			}
			return { data: null };
		});
		const listPasskeys = { set: vi.fn() };
		const store = { notify: vi.fn() };
		const actions = getPasskeyActions(fetchMock as any, {
			$listPasskeys: listPasskeys as any,
			$store: store as any,
		});

		mocks.startRegistration.mockResolvedValue({
			clientExtensionResults: {},
			response: {
				transports: ["internal"],
			},
		});

		await actions.passkey.addPasskey();

		expect(listPasskeys.set).toHaveBeenCalled();
		expect(store.notify).not.toHaveBeenCalledWith("$sessionSignal");
	});
});
