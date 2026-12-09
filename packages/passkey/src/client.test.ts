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
			cause: Error;
		}) {
			super(message, { cause });
			this.name = cause.name;
			this.code = code;
		}
	},
}));

const webAuthnError = (code: string, cause = new Error("cause")) => {
	const error = new WebAuthnError({
		code,
		message: `WebAuthn failure: ${code}`,
		cause,
	} as never);
	return error;
};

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
	describe("sign-in WebAuthn error mapping", () => {
		it.each([
			["ERROR_CEREMONY_ABORTED", "AbortError"],
			["ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY", "NotAllowedError"],
		] as const)("maps %s (cause %s) to AUTH_CANCELLED", async (code, cause) => {
			mocks.startAuthentication.mockRejectedValueOnce(
				webAuthnError(code, domException(cause)),
			);

			const result = await createAuthenticationActions().signIn.passkey();

			expect(result).toMatchObject({
				data: null,
				error: {
					code: "AUTH_CANCELLED",
					message: PASSKEY_ERROR_CODES.AUTH_CANCELLED.message,
					status: 400,
				},
			});
		});

		it.each([
			["ERROR_INVALID_RP_ID", "SecurityError"],
			["ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY", "SecurityError"],
		] as const)(
			"leaves %s (cause %s) raw with the library message",
			async (code, cause) => {
				mocks.startAuthentication.mockRejectedValueOnce(
					webAuthnError(code, domException(cause)),
				);

				const result = await createAuthenticationActions().signIn.passkey();

				expect(result).toMatchObject({
					data: null,
					error: { code, message: `WebAuthn failure: ${code}`, status: 400 },
				});
			},
		);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/8071
	 */
	describe("passkey.stepUp", () => {
		const stepUpActions = () => {
			const fetchMock = vi.fn(async (path: string) =>
				path === "/passkey/generate-step-up-options"
					? {
							data: {
								challenge: "challenge",
								rpId: "example.com",
								allowCredentials: [{ id: "credential", type: "public-key" }],
							},
						}
					: { data: null },
			);
			return { fetchMock, actions: createActions(fetchMock) };
		};

		it("requests options for the action and returns the response without verifying it", async () => {
			const response = { id: "credential", clientExtensionResults: {} };
			mocks.startAuthentication.mockResolvedValueOnce(response);
			const { fetchMock, actions } = stepUpActions();

			const result = await actions.passkey.stepUp({ action: "close-account" });

			expect(result).toEqual({ data: { response }, error: null });
			expect(fetchMock).toHaveBeenCalledOnce();
			expect(fetchMock).toHaveBeenCalledWith(
				"/passkey/generate-step-up-options",
				expect.objectContaining({
					method: "POST",
					body: { action: "close-account" },
				}),
			);
			expect(
				mocks.startAuthentication.mock.calls.at(-1)?.[0].optionsJSON
					.allowCredentials,
			).toEqual([{ id: "credential", type: "public-key" }]);
		});

		it("maps a cancelled prompt to AUTH_CANCELLED", async () => {
			mocks.startAuthentication.mockRejectedValueOnce(
				webAuthnError(
					"ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY",
					domException("NotAllowedError"),
				),
			);

			const result = await stepUpActions().actions.passkey.stepUp();

			expect(result).toMatchObject({
				data: null,
				error: { code: "AUTH_CANCELLED", status: 400 },
			});
		});

		it("returns the options error without a prompt", async () => {
			const error = { code: "NO_PASSKEYS_REGISTERED", status: 400 };
			const calls = mocks.startAuthentication.mock.calls.length;
			const actions = createActions(vi.fn(async () => ({ data: null, error })));

			const result = await actions.passkey.stepUp();

			expect(result).toEqual({ data: null, error });
			expect(mocks.startAuthentication.mock.calls.length).toBe(calls);
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/8071
	 */
	describe("addPasskey with a step-up confirmation", () => {
		const stepUpOptions = {
			challenge: "step-up-challenge",
			rpId: "example.com",
			allowCredentials: [{ id: "existing", type: "public-key" }],
		};
		const registrationActions = () => {
			const fetchMock = vi.fn(async (path: string) => {
				if (path === "/passkey/generate-register-options") {
					return {
						data: {
							challenge: "challenge",
							rp: { name: "Test", id: "example.com" },
							user: { id: "user", name: "user" },
							pubKeyCredParams: [],
							stepUp: stepUpOptions,
						},
					};
				}
				return { data: { id: "passkey-id", userId: "user" } };
			});
			return { fetchMock, actions: createActions(fetchMock) };
		};

		it("confirms with an existing passkey and sends the confirmation", async () => {
			const assertion = { id: "existing", clientExtensionResults: {} };
			mocks.startAuthentication.mockResolvedValueOnce(assertion);
			mocks.startRegistration.mockResolvedValueOnce({
				id: "new",
				clientExtensionResults: {},
				response: {},
			});
			const { fetchMock, actions } = registrationActions();

			const result = await actions.passkey.addPasskey();

			expect(result.data).toMatchObject({ id: "passkey-id" });
			expect(
				mocks.startAuthentication.mock.calls.at(-1)?.[0].optionsJSON,
			).toEqual(stepUpOptions);
			expect(
				mocks.startRegistration.mock.calls.at(-1)?.[0].optionsJSON,
			).not.toHaveProperty("stepUp");
			expect(fetchMock).toHaveBeenCalledWith(
				"/passkey/verify-registration",
				expect.objectContaining({
					body: expect.objectContaining({ stepUp: assertion }),
				}),
			);
		});

		it("stops before creating a passkey when the confirmation is cancelled", async () => {
			mocks.startAuthentication.mockRejectedValueOnce(
				webAuthnError(
					"ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY",
					domException("NotAllowedError"),
				),
			);
			const registrations = mocks.startRegistration.mock.calls.length;
			const { fetchMock, actions } = registrationActions();

			const result = await actions.passkey.addPasskey();

			expect(result).toMatchObject({
				data: null,
				error: { code: "AUTH_CANCELLED", status: 400 },
			});
			expect(mocks.startRegistration.mock.calls.length).toBe(registrations);
			expect(fetchMock).toHaveBeenCalledOnce();
		});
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
	 * @see https://github.com/better-auth/better-auth/issues/9772
	 */
	describe("signIn.passkey allowCredentials", () => {
		const setup = (
			serverAllow?: { id: string; type: "public-key"; transports?: string[] }[],
		) => {
			const fetchMock = vi.fn(async (path: string) => {
				if (path === "/passkey/generate-authenticate-options") {
					return {
						data: {
							challenge: "challenge",
							rpId: "example.com",
							...(serverAllow && { allowCredentials: serverAllow }),
							userVerification: "preferred",
						},
					};
				}
				if (path === "/passkey/verify-authentication") {
					return { data: { session: { id: "session" }, user: { id: "user" } } };
				}
				return { data: null };
			});
			const actions = getPasskeyActions(fetchMock as never, {
				$listPasskeys: { set: vi.fn() } as never,
				$store: { notify: vi.fn() } as never,
			});
			mocks.startAuthentication.mockReset();
			mocks.startAuthentication.mockResolvedValue({
				clientExtensionResults: {},
			});
			return actions;
		};
		const sent = () => mocks.startAuthentication.mock.calls[0]![0];

		const server = [
			{ id: "a", type: "public-key" as const, transports: ["internal"] },
			{ id: "b", type: "public-key" as const },
		];

		it("keeps the server list when the option is omitted", async () => {
			await setup(server).signIn.passkey();
			expect(sent().optionsJSON.allowCredentials).toEqual(server);
		});

		it("applies no filter for an empty list", async () => {
			await setup(server).signIn.passkey({ allowCredentials: [] });
			expect(sent().optionsJSON.allowCredentials).toEqual(server);
		});

		it("keeps only server descriptors that overlap, preserving transports", async () => {
			await setup(server).signIn.passkey({
				allowCredentials: [
					{ id: "a", type: "public-key" },
					{ id: "z", type: "public-key" },
				],
			});
			expect(sent().optionsJSON.allowCredentials).toEqual([server[0]]);
			expect(sent().optionsJSON.allowCredentials[0].transports).toEqual([
				"internal",
			]);
		});

		it("returns an error without starting authentication when nothing overlaps", async () => {
			const result = await setup(server).signIn.passkey({
				allowCredentials: [{ id: "z", type: "public-key" }],
			});
			expect(mocks.startAuthentication).not.toHaveBeenCalled();
			const error = result.error as { code?: string; message?: string };
			expect(error.code).toBe("NO_MATCHING_CREDENTIAL");
			expect(error.message).toBe(
				PASSKEY_ERROR_CODES.NO_MATCHING_CREDENTIAL.message,
			);
		});

		it("uses the caller list when the server sent none", async () => {
			const list = [
				{ id: "x", type: "public-key" as const, transports: ["usb" as const] },
			];
			await setup().signIn.passkey({ allowCredentials: list });
			expect(sent().optionsJSON.allowCredentials).toEqual(list);
		});

		it("ignores the list with autoFill", async () => {
			await setup(server).signIn.passkey({
				autoFill: true,
				// @ts-expect-error autoFill cannot be combined with allowCredentials
				allowCredentials: [{ id: "z", type: "public-key" }],
			});
			expect(sent().optionsJSON.allowCredentials).toEqual(server);
			expect(sent().useBrowserAutofill).toBe(true);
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

	/**
	 * @see https://github.com/better-auth/better-auth/issues/12859
	 */
	it("does not pass passkey name in query to generate-register-options", async () => {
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
						name: "Work laptop",
						userId: "user",
					},
				};
			}
			return { data: null };
		});
		const listPasskeys = { set: vi.fn() };
		const store = { notify: vi.fn() };
		const actions = getPasskeyActions(fetchMock as never, {
			$listPasskeys: listPasskeys as never,
			$store: store as never,
		});

		mocks.startRegistration.mockResolvedValueOnce({
			clientExtensionResults: {},
			response: {
				transports: ["internal"],
			},
		});

		await actions.passkey.addPasskey({
			name: "Work laptop",
		});

		expect(fetchMock).toHaveBeenCalledWith(
			"/passkey/generate-register-options",
			expect.objectContaining({
				query: expect.not.objectContaining({
					name: "Work laptop",
				}),
			}),
		);
		expect(fetchMock).toHaveBeenCalledWith(
			"/passkey/verify-registration",
			expect.objectContaining({
				body: expect.objectContaining({
					name: "Work laptop",
				}),
			}),
		);
	});
});
