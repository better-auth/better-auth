import { assert, describe, expect, it } from "vitest";
import { getTestInstance } from "../../test-utils/test-instance";
import { siweClient } from "./client";
import { siwe } from "./index";

describe("siwe", async () => {
	const walletAddress = "0x000000000000000000000000000000000000dEaD";
	const domain = "example.com";
	const chainId = 1; // Ethereum mainnet
	const NONCE = "A1b2C3d4E5f6G7h8J";

	// Builds a valid ERC-4361 message bound to the server-issued nonce. The
	// plugin now parses and validates this message, so tests must sign a real
	// SIWE message rather than an arbitrary string.
	const siweMessage = (opts?: {
		domain?: string;
		address?: string;
		chainId?: number;
		nonce?: string;
		expirationTime?: string;
		notBefore?: string;
	}) => {
		const d = opts?.domain ?? domain;
		const a = opts?.address ?? walletAddress;
		const c = opts?.chainId ?? chainId;
		const n = opts?.nonce ?? NONCE;
		let msg =
			`${d} wants you to sign in with your Ethereum account:\n` +
			`${a}\n\n` +
			`Sign in.\n\n` +
			`URI: https://${d}\n` +
			`Version: 1\n` +
			`Chain ID: ${c}\n` +
			`Nonce: ${n}\n` +
			`Issued At: 2024-01-01T00:00:00.000Z`;
		if (opts?.expirationTime)
			msg += `\nExpiration Time: ${opts.expirationTime}`;
		if (opts?.notBefore) msg += `\nNot Before: ${opts.notBefore}`;
		return msg;
	};

	/**
	 * @see https://github.com/better-auth/better-auth/issues/8116
	 */
	it("should generate a valid nonce before the wallet address and chain are known", async () => {
		const { client } = await getTestInstance(
			{
				plugins: [
					siwe({
						domain,
						async getNonce() {
							return "A1b2C3d4E5f6G7h8J";
						},
						async verifyMessage({ signature }) {
							// Mirrors the documented viem pattern: signature recovery only.
							return signature === "valid_signature";
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [siweClient()],
				},
			},
		);
		const { data } = await client.siwe.nonce();
		// to be of type string
		expect(typeof data?.nonce).toBe("string");
		// to be 17 alphanumeric characters (96 bits of entropy)
		expect(data?.nonce).toMatch(/^[a-zA-Z0-9]{17}$/);
	});

	it("should allow an empty body when generating a nonce", async () => {
		const { client } = await getTestInstance(
			{
				plugins: [
					siwe({
						domain,
						async getNonce() {
							return "A1b2C3d4E5f6G7h8J";
						},
						async verifyMessage({ signature }) {
							// Mirrors the documented viem pattern: signature recovery only.
							return signature === "valid_signature";
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [siweClient()],
				},
			},
		);
		const { data } = await client.siwe.nonce();
		expect(typeof data?.nonce).toBe("string");
		expect(data?.nonce).toMatch(/^[a-zA-Z0-9]{17}$/);
	});

	it("should reject obsolete wallet-bound nonce inputs", async () => {
		const { client } = await getTestInstance(
			{
				plugins: [
					siwe({
						domain,
						async getNonce() {
							return "A1b2C3d4E5f6G7h8J";
						},
						async verifyMessage({ signature }) {
							// Mirrors the documented viem pattern: signature recovery only.
							return signature === "valid_signature";
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [siweClient()],
				},
			},
		);

		const { error } = await client.$fetch("/siwe/nonce", {
			method: "POST",
			body: { walletAddress, chainId },
		});

		expect(error).toBeDefined();
		expect(error?.status).toBe(400);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/8631
	 */
	it("should support getNonce alias", async () => {
		const { client } = await getTestInstance(
			{
				plugins: [
					siwe({
						domain,
						async getNonce() {
							return "A1b2C3d4E5f6G7h8J";
						},
						async verifyMessage({ signature }) {
							// Mirrors the documented viem pattern: signature recovery only.
							return signature === "valid_signature";
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [siweClient()],
				},
			},
		);

		const { data, error } = await client.siwe.getNonce();

		expect(error).toBeNull();
		expect(data?.nonce).toBe("A1b2C3d4E5f6G7h8J");
	});

	it("should reject server nonce generation that does not follow ERC-4361", async () => {
		const { client } = await getTestInstance(
			{
				plugins: [
					siwe({
						domain,
						async getNonce() {
							return "your-secure-random-nonce";
						},
						async verifyMessage({ signature }) {
							// Mirrors the documented viem pattern: signature recovery only.
							return signature === "valid_signature";
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [siweClient()],
				},
			},
		);

		const { error } = await client.siwe.nonce();

		expect(error).toBeDefined();
		expect(error?.status).toBe(500);
		expect(error?.code).toBe("SIWE_INVALID_NONCE");
	});

	it("should reject verification if nonce is missing", async () => {
		const { client } = await getTestInstance(
			{
				plugins: [
					siwe({
						domain,
						async getNonce() {
							return "A1b2C3d4E5f6G7h8J";
						},
						async verifyMessage({ signature }) {
							// Mirrors the documented viem pattern: signature recovery only.
							return signature === "valid_signature";
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [siweClient()],
				},
			},
		);
		const { error } = await client.siwe.verify({
			message: siweMessage(),
			signature: "valid_signature",
		});

		expect(error).toBeDefined();
		expect(error?.status).toBe(401);
		expect(error?.code).toBe("UNAUTHORIZED_INVALID_OR_EXPIRED_NONCE");
		expect(error?.message).toMatch(/nonce/i);
	});

	it.each([
		{ name: "short", nonce: "abc1234" },
		{ name: "non-alphanumeric", nonce: "some-other-nonce" },
		{ name: "oversized", nonce: "A".repeat(251) },
	])(
		"should reject a signed SIWE message with a $name nonce before lookup",
		async ({ nonce }) => {
			const { client, auth } = await getTestInstance(
				{
					plugins: [
						siwe({
							domain,
							async getNonce() {
								return "A1b2C3d4E5f6G7h8J";
							},
							async verifyMessage({ signature }) {
								// Mirrors the documented viem pattern: signature recovery only.
								return signature === "valid_signature";
							},
						}),
					],
				},
				{
					clientOptions: {
						plugins: [siweClient()],
					},
				},
			);
			const context = await auth.$context;
			const consumeVerificationValue =
				context.internalAdapter.consumeVerificationValue;
			let consumedVerificationValue = false;
			context.internalAdapter.consumeVerificationValue = async (identifier) => {
				consumedVerificationValue = true;
				return consumeVerificationValue(identifier);
			};

			try {
				const { error } = await client.siwe.verify({
					message: siweMessage({ nonce }),
					signature: "valid_signature",
				});

				expect(error).toBeDefined();
				expect(error?.status).toBe(401);
				expect(error?.code).toBe("UNAUTHORIZED_SIWE_MESSAGE_MISMATCH");
				expect(consumedVerificationValue).toBe(false);
			} finally {
				context.internalAdapter.consumeVerificationValue =
					consumeVerificationValue;
			}
		},
	);

	it("should reject a signed SIWE message without a valid address", async () => {
		const { client } = await getTestInstance(
			{
				plugins: [
					siwe({
						domain,
						async getNonce() {
							return "A1b2C3d4E5f6G7h8J";
						},
						async verifyMessage({ signature }) {
							// Mirrors the documented viem pattern: signature recovery only.
							return signature === "valid_signature";
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [siweClient()],
				},
			},
		);
		await client.siwe.nonce();
		const { error } = await client.siwe.verify({
			message: siweMessage({ address: "invalid" }),
			signature: "valid_signature",
		});
		expect(error).toBeDefined();
		expect(error?.status).toBe(401);
		expect(error?.code).toBe("UNAUTHORIZED_SIWE_MESSAGE_MISMATCH");
	});

	it("should reject verification with invalid signature", async () => {
		const { client } = await getTestInstance(
			{
				plugins: [
					siwe({
						domain,
						async getNonce() {
							return "A1b2C3d4E5f6G7h8J";
						},
						async verifyMessage({ signature }) {
							// Mirrors the documented viem pattern: signature recovery only.
							return signature === "valid_signature";
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [siweClient()],
				},
			},
		);
		await client.siwe.nonce();
		const { error } = await client.siwe.verify({
			message: siweMessage(),
			signature: "invalid_signature",
		});
		expect(error).toBeDefined();
		expect(error?.status).toBe(401);
	});

	it("should reject a signed SIWE message without a positive chain ID", async () => {
		const { client } = await getTestInstance(
			{
				plugins: [
					siwe({
						domain,
						async getNonce() {
							return "A1b2C3d4E5f6G7h8J";
						},
						async verifyMessage({ signature }) {
							// Mirrors the documented viem pattern: signature recovery only.
							return signature === "valid_signature";
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [siweClient()],
				},
			},
		);
		await client.siwe.nonce();
		const { error } = await client.siwe.verify({
			message: siweMessage().replace("Chain ID: 1", "Chain ID: 0"),
			signature: "valid_signature",
		});
		expect(error).toBeDefined();
		expect(error?.status).toBe(401);
		expect(error?.code).toBe("UNAUTHORIZED_SIWE_MESSAGE_MISMATCH");
	});

	it("should reject obsolete wallet-bound verification inputs", async () => {
		const { client } = await getTestInstance(
			{
				plugins: [
					siwe({
						domain,
						async getNonce() {
							return "A1b2C3d4E5f6G7h8J";
						},
						async verifyMessage({ signature }) {
							// Mirrors the documented viem pattern: signature recovery only.
							return signature === "valid_signature";
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [siweClient()],
				},
			},
		);
		await client.siwe.nonce();

		const { error } = await client.$fetch("/siwe/verify", {
			method: "POST",
			body: {
				message: siweMessage(),
				signature: "valid_signature",
				walletAddress,
				chainId,
			},
		});

		expect(error).toBeDefined();
		expect(error?.status).toBe(400);
	});

	it("should reject invalid message", async () => {
		const { client } = await getTestInstance(
			{
				plugins: [
					siwe({
						domain,
						async getNonce() {
							return "A1b2C3d4E5f6G7h8J";
						},
						async verifyMessage({ signature }) {
							// Mirrors the documented viem pattern: signature recovery only.
							return signature === "valid_signature";
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [siweClient()],
				},
			},
		);
		const { error } = await client.siwe.verify({
			message: "invalid_message",
			signature: "valid_signature",
		});
		expect(error).toBeDefined();
		expect(error?.status).toBe(401);
	});

	it("should reject verification without email when anonymous is false", async () => {
		const { client } = await getTestInstance(
			{
				plugins: [
					siwe({
						domain,
						anonymous: false,
						async getNonce() {
							return "A1b2C3d4E5f6G7h8J";
						},
						async verifyMessage({ signature }) {
							// Mirrors the documented viem pattern: signature recovery only.
							return signature === "valid_signature";
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [siweClient()],
				},
			},
		);

		const { error } = await client.siwe.verify({
			message: siweMessage(),
			signature: "valid_signature",
			email: undefined,
		});
		expect(error).toBeDefined();
		expect(error?.status).toBe(400);
		expect(error?.message).toBe(
			"[body.email] Email is required when the anonymous plugin option is disabled.",
		);
	});

	it("should accept verification with email when anonymous is false", async () => {
		const { auth, client } = await getTestInstance(
			{
				plugins: [
					siwe({
						domain,
						anonymous: false,
						async getNonce() {
							return "A1b2C3d4E5f6G7h8J";
						},
						async verifyMessage({ signature }) {
							// Mirrors the documented viem pattern: signature recovery only.
							return signature === "valid_signature";
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [siweClient()],
				},
			},
		);

		await client.siwe.nonce();

		const { data, error } = await client.siwe.verify({
			message: siweMessage(),
			signature: "valid_signature",
			email: "user@example.com",
		});
		expect(error).toBeNull();
		expect(data?.success).toBe(true);
		assert(data, "SIWE verification should return a user");
		const accounts = await (await auth.$context).internalAdapter.findAccounts(
			data.user.id,
		);
		expect(accounts).toContainEqual(
			expect.objectContaining({
				providerId: "siwe",
				accountId: `${walletAddress}:${chainId}`,
			}),
		);
	});

	it.each([
		new Error(
			"reserveVerificationValue requires database-backed verification storage. Set verification.storeInDatabase to true for flows that reserve verification values.",
		),
		new Error("reservation adapter unavailable"),
	])(
		"should keep wallet email fallback when email reservation fails with %s",
		async (reservationError) => {
			const { client, auth, sessionSetter } = await getTestInstance(
				{
					plugins: [
						siwe({
							domain,
							anonymous: false,
							async getNonce() {
								return "A1b2C3d4E5f6G7h8J";
							},
							async verifyMessage({ signature }) {
								return signature === "valid_signature";
							},
						}),
					],
				},
				{
					clientOptions: {
						plugins: [siweClient()],
					},
				},
			);
			const context = await auth.$context;
			const reserveVerificationValue =
				context.internalAdapter.reserveVerificationValue;
			context.internalAdapter.reserveVerificationValue = async () => {
				throw reservationError;
			};
			const headers = new Headers();

			try {
				await client.siwe.nonce();
				const { data, error } = await client.siwe.verify({
					message: siweMessage(),
					signature: "valid_signature",
					email: "user@example.com",
					fetchOptions: { onSuccess: sessionSetter(headers) },
				});

				expect(error).toBeNull();
				expect(data?.success).toBe(true);

				const session = await client.getSession({ fetchOptions: { headers } });
				expect(session.data?.user.email).not.toBe("user@example.com");
				expect(session.data?.user.email).toBe(
					`${walletAddress.toLowerCase()}@siwe.placeholder.invalid`,
				);
			} finally {
				context.internalAdapter.reserveVerificationValue =
					reserveVerificationValue;
			}
		},
	);

	it("should not leave a user behind when creating the SIWE account fails", async () => {
		const { client, db } = await getTestInstance(
			{
				databaseHooks: {
					account: {
						create: {
							async before() {
								throw new Error("rejected by account hook");
							},
						},
					},
				},
				plugins: [
					siwe({
						domain,
						async getNonce() {
							return "A1b2C3d4E5f6G7h8J";
						},
						async verifyMessage({ signature }) {
							return signature === "valid_signature";
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [siweClient()],
				},
				disableTestUser: true,
			},
		);

		await client.siwe.nonce();
		const { error } = await client.siwe.verify({
			message: siweMessage(),
			signature: "valid_signature",
		});

		expect(error?.status).toBe(401);
		expect(await db.findMany({ model: "user" })).toEqual([]);
		expect(await db.findMany({ model: "walletAddress" })).toEqual([]);
	});

	it("should not expose internal error messages when verification fails unexpectedly", async () => {
		const { client } = await getTestInstance(
			{
				databaseHooks: {
					session: {
						create: {
							async before() {
								throw new Error('relation "session" does not exist');
							},
						},
					},
				},
				plugins: [
					siwe({
						domain,
						async getNonce() {
							return NONCE;
						},
						async verifyMessage({ signature }) {
							return signature === "valid_signature";
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [siweClient()],
				},
				disableTestUser: true,
			},
		);

		await client.siwe.nonce();
		const { error } = await client.siwe.verify({
			message: siweMessage(),
			signature: "valid_signature",
		});

		expect(error?.status).toBe(401);
		expect(JSON.stringify(error)).not.toContain("does not exist");
	});

	it("should reject new SIWE user when validateUserInfo returns error", async () => {
		const { client } = await getTestInstance(
			{
				user: {
					validateUserInfo({ source }) {
						expect(source.method).toBe("siwe");
						return {
							error: "siwe_blocked",
							errorDescription: "SIWE sign-up is not allowed",
						};
					},
				},
				plugins: [
					siwe({
						domain,
						anonymous: false,
						async getNonce() {
							return "A1b2C3d4E5f6G7h8J";
						},
						async verifyMessage({ signature }) {
							return signature === "valid_signature";
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [siweClient()],
				},
				disableTestUser: true,
			},
		);

		await client.siwe.nonce();
		const { error } = await client.siwe.verify({
			message: siweMessage(),
			signature: "valid_signature",
			email: "siwe@example.com",
		});

		expect(error?.code).toBe("siwe_blocked");
		expect(error?.message).toBe("SIWE sign-up is not allowed");
	});

	it("should not bind a caller-supplied email that already belongs to another account", async () => {
		const { client, testUser, db, sessionSetter } = await getTestInstance(
			{
				plugins: [
					siwe({
						domain,
						anonymous: false,
						async getNonce() {
							return "A1b2C3d4E5f6G7h8J";
						},
						async verifyMessage({ signature }) {
							return signature === "valid_signature";
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [siweClient()],
				},
			},
		);

		const headers = new Headers();
		await client.siwe.nonce();

		const { data, error } = await client.siwe.verify({
			message: siweMessage(),
			signature: "valid_signature",
			email: testUser.email,
			fetchOptions: { onSuccess: sessionSetter(headers) },
		});

		// Sign-in succeeds with no distinct error, so the response does not reveal
		// whether the email is already registered.
		expect(error).toBeNull();
		expect(data?.success).toBe(true);

		// The wallet account does not adopt the existing email; it keeps the
		// wallet-derived address, and the email stays on one account.
		const session = await client.getSession({ fetchOptions: { headers } });
		expect(session.data?.user.email).not.toBe(testUser.email);
		const usersWithEmail = await db.findMany({
			model: "user",
			where: [{ field: "email", value: testUser.email }],
		});
		expect(usersWithEmail).toHaveLength(1);
	});

	it("should fall back to the wallet email when another sign-up takes the claimed email mid-request", async () => {
		const claimedEmail = "siwe@example.com";
		const { client, auth, db } = await getTestInstance(
			{
				plugins: [
					siwe({
						domain,
						anonymous: false,
						async getNonce() {
							return "A1b2C3d4E5f6G7h8J";
						},
						async verifyMessage({ signature }) {
							return signature === "valid_signature";
						},
						// Runs between the email check and the insert, so another
						// sign-up can take the email in this window.
						async ensLookup() {
							const { adapter } = await auth.$context;
							const racer = await adapter.findOne({
								model: "user",
								where: [{ field: "email", value: claimedEmail }],
							});
							if (!racer) {
								await adapter.create({
									model: "user",
									data: {
										email: claimedEmail,
										name: "racer",
										emailVerified: false,
										createdAt: new Date(),
										updatedAt: new Date(),
									},
								});
							}
							return { name: "", avatar: "" };
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [siweClient()],
				},
				disableTestUser: true,
			},
		);

		await client.siwe.nonce();
		const { data, error } = await client.siwe.verify({
			message: siweMessage(),
			signature: "valid_signature",
			email: claimedEmail,
		});

		expect(error).toBeNull();
		expect(data?.success).toBe(true);
		expect(await db.findMany({ model: "user" })).toHaveLength(2);
		const usersWithEmail = await db.findMany({
			model: "user",
			where: [{ field: "email", value: claimedEmail }],
		});
		expect(usersWithEmail).toHaveLength(1);
	});

	it("should not retry with the wallet email after the SIWE user was created", async () => {
		const { client, db } = await getTestInstance(
			{
				databaseHooks: {
					account: {
						create: {
							async after() {
								throw new Error("rejected by account hook");
							},
						},
					},
				},
				plugins: [
					siwe({
						domain,
						anonymous: false,
						async getNonce() {
							return "A1b2C3d4E5f6G7h8J";
						},
						async verifyMessage({ signature }) {
							return signature === "valid_signature";
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [siweClient()],
				},
				disableTestUser: true,
			},
		);

		await client.siwe.nonce();
		const { error } = await client.siwe.verify({
			message: siweMessage(),
			signature: "valid_signature",
			email: "siwe@example.com",
		});

		expect(error?.status).toBe(401);
		expect(await db.findMany({ model: "user" })).toHaveLength(1);
	});

	it("should treat a case-variant of an existing email as the same email", async () => {
		const otherWallet = "0x000000000000000000000000000000000000bEEF";
		const { client, sessionSetter } = await getTestInstance(
			{
				plugins: [
					siwe({
						domain,
						anonymous: false,
						async getNonce() {
							return "A1b2C3d4E5f6G7h8J";
						},
						async verifyMessage({ signature }) {
							return signature === "valid_signature";
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [siweClient()],
				},
			},
		);

		// First wallet claims a mixed-case email; it is stored normalized.
		const firstHeaders = new Headers();
		await client.siwe.nonce();
		const first = await client.siwe.verify({
			message: siweMessage(),
			signature: "valid_signature",
			email: "Mixed@Case.com",
			fetchOptions: { onSuccess: sessionSetter(firstHeaders) },
		});
		expect(first.error).toBeNull();
		const firstSession = await client.getSession({
			fetchOptions: { headers: firstHeaders },
		});
		expect(firstSession.data?.user.email).toBe("mixed@case.com");

		// A different wallet presenting the lowercase variant must not claim it.
		const secondHeaders = new Headers();
		await client.siwe.nonce();
		const second = await client.siwe.verify({
			message: siweMessage({ address: otherWallet }),
			signature: "valid_signature",
			email: "mixed@case.com",
			fetchOptions: { onSuccess: sessionSetter(secondHeaders) },
		});
		expect(second.error).toBeNull();
		const secondSession = await client.getSession({
			fetchOptions: { headers: secondHeaders },
		});
		expect(secondSession.data?.user.email).not.toBe("mixed@case.com");
	});

	it("should reject invalid email format when anonymous is false", async () => {
		const { client } = await getTestInstance(
			{
				plugins: [
					siwe({
						domain,
						anonymous: false,
						async getNonce() {
							return "A1b2C3d4E5f6G7h8J";
						},
						async verifyMessage({ signature }) {
							// Mirrors the documented viem pattern: signature recovery only.
							return signature === "valid_signature";
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [siweClient()],
				},
			},
		);

		const { error } = await client.siwe.verify({
			message: siweMessage(),
			signature: "valid_signature",
			email: "not-an-email",
		});
		expect(error).toBeDefined();
		expect(error?.status).toBe(400);
		expect(error?.message).toBe("[body.email] Invalid email address");
	});

	it("uses a namespaced placeholder email when no email is provided", async () => {
		const { client, sessionSetter } = await getTestInstance(
			{
				plugins: [
					siwe({
						domain,
						// anonymous: true by default
						async getNonce() {
							return "A1b2C3d4E5f6G7h8J";
						},
						async verifyMessage({ signature }) {
							// Mirrors the documented viem pattern: signature recovery only.
							return signature === "valid_signature";
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [siweClient()],
				},
			},
		);

		const headers = new Headers();
		await client.siwe.nonce();
		const { data, error } = await client.siwe.verify({
			message: siweMessage(),
			signature: "valid_signature",
			fetchOptions: { onSuccess: sessionSetter(headers) },
		});
		expect(error).toBeNull();
		expect(data?.success).toBe(true);
		const session = await client.getSession({ fetchOptions: { headers } });

		expect(session.data?.user.email).toBe(
			`${walletAddress.toLowerCase()}@siwe.placeholder.invalid`,
		);
	});

	// The nonce is single-use. Two requests presenting the same valid nonce at
	// the same time must collapse to exactly one authenticated session: the
	// first request to consume the row wins, the racer sees the row already
	// gone. Without an atomic consume, both reads observe the row before either
	// delete lands and both mint a session, replaying a single-use login.
	it("should mint exactly one session when the same nonce is verified concurrently", async () => {
		const { client, auth } = await getTestInstance(
			{
				plugins: [
					siwe({
						domain,
						async getNonce() {
							return NONCE;
						},
						async verifyMessage({ signature }) {
							// Stall inside signature verification to widen the window
							// between the two requests. With a non-atomic nonce read both
							// requests would already have passed the nonce check and would
							// both mint a session; the atomic consume rejects the racer
							// before it ever reaches this point.
							await new Promise((resolve) => setTimeout(resolve, 50));
							return signature === "valid_signature";
						},
					}),
				],
			},
			{ clientOptions: { plugins: [siweClient()] } },
		);

		await client.siwe.nonce();

		const ctx = await auth.$context;
		const sessionsBefore = await ctx.adapter.findMany({ model: "session" });

		const verifyOnce = () =>
			client.siwe.verify({
				message: siweMessage(),
				signature: "valid_signature",
			});

		const [first, second] = await Promise.all([verifyOnce(), verifyOnce()]);

		const successes = [first, second].filter((r) => r.data?.success === true);
		const failures = [first, second].filter((r) => r.error != null);
		expect(successes.length).toBe(1);
		expect(failures.length).toBe(1);
		expect(failures[0]?.error?.status).toBe(401);

		// Exactly one wallet record and one new session for the SIWE login.
		const wallets = await ctx.adapter.findMany({
			model: "walletAddress",
			where: [{ field: "address", operator: "eq", value: walletAddress }],
		});
		expect(wallets.length).toBe(1);
		const sessionsAfter = await ctx.adapter.findMany({ model: "session" });
		expect(sessionsAfter.length).toBe(sessionsBefore.length + 1);
	});

	// An expired nonce must be rejected even before any signature work, and the
	// expired row must still be burned so it can never be replayed later.
	it("should reject an expired nonce and consume the row", async () => {
		const { client, auth } = await getTestInstance(
			{
				plugins: [
					siwe({
						domain,
						async getNonce() {
							return NONCE;
						},
						async verifyMessage({ signature }) {
							return signature === "valid_signature";
						},
					}),
				],
			},
			{ clientOptions: { plugins: [siweClient()] } },
		);

		const ctx = await auth.$context;
		const identifier = `siwe:${NONCE}`;
		await ctx.internalAdapter.createVerificationValue({
			identifier,
			value: NONCE,
			expiresAt: new Date(Date.now() - 1000),
		});

		const { error } = await client.siwe.verify({
			message: siweMessage(),
			signature: "valid_signature",
		});
		expect(error?.status).toBe(401);
		expect(error?.code).toBe("UNAUTHORIZED_INVALID_OR_EXPIRED_NONCE");

		// The expired row is gone, so a retry cannot replay it.
		const remaining =
			await ctx.internalAdapter.findVerificationValue(identifier);
		expect(remaining).toBeNull();
	});

	it("should not allow nonce reuse", async () => {
		const { client } = await getTestInstance(
			{
				plugins: [
					siwe({
						domain,
						async getNonce() {
							return "A1b2C3d4E5f6G7h8J";
						},
						async verifyMessage({ signature }) {
							// Mirrors the documented viem pattern: signature recovery only.
							return signature === "valid_signature";
						},
					}),
				],
			},
			{
				clientOptions: { plugins: [siweClient()] },
			},
		);

		await client.siwe.nonce();
		const first = await client.siwe.verify({
			message: siweMessage(),
			signature: "valid_signature",
		});
		expect(first.error).toBeNull();
		expect(first.data?.success).toBe(true);

		// Try to verify again with the same nonce
		const second = await client.siwe.verify({
			message: siweMessage(),
			signature: "valid_signature",
		});
		expect(second.error).toBeDefined();
		expect(second.error?.status).toBe(401);
		expect(second.error?.code).toBe("UNAUTHORIZED_INVALID_OR_EXPIRED_NONCE");
	});

	it("should reject empty string email when anonymous is false", async () => {
		const { client } = await getTestInstance(
			{
				plugins: [
					siwe({
						domain,
						anonymous: false,
						async getNonce() {
							return "A1b2C3d4E5f6G7h8J";
						},
						async verifyMessage({ signature }) {
							// Mirrors the documented viem pattern: signature recovery only.
							return signature === "valid_signature";
						},
					}),
				],
			},
			{
				clientOptions: { plugins: [siweClient()] },
			},
		);

		await client.siwe.nonce();
		const { error } = await client.siwe.verify({
			message: siweMessage(),
			signature: "valid_signature",
			email: "",
		});
		expect(error).toBeDefined();
		expect(error?.status).toBe(400);
		expect(error?.message).toBe(
			"[body.email] Invalid email address; [body.email] Email is required when the anonymous plugin option is disabled.",
		);
	});

	it("should store and return the wallet address in checksum format", async () => {
		const { client, auth } = await getTestInstance(
			{
				plugins: [
					siwe({
						domain,
						async getNonce() {
							return "A1b2C3d4E5f6G7h8J";
						},
						async verifyMessage({ signature }) {
							// Mirrors the documented viem pattern: signature recovery only.
							return signature === "valid_signature";
						},
					}),
				],
			},
			{
				clientOptions: { plugins: [siweClient()] },
			},
		);

		// Use lowercase address
		await client.siwe.nonce();
		const { data } = await client.siwe.verify({
			message: siweMessage({ address: walletAddress.toLowerCase() }),
			signature: "valid_signature",
		});
		expect(data?.success).toBe(true);

		// Fetch wallet address from the adapter
		const walletAddresses: any[] = await (await auth.$context).adapter.findMany(
			{
				model: "walletAddress",
				where: [{ field: "address", operator: "eq", value: walletAddress }],
			},
		);
		expect(walletAddresses.length).toBe(1);
		expect(walletAddresses[0]?.address).toBe(walletAddress); // checksummed

		// Try with uppercase address, should not create a new wallet address entry
		const uppercaseWalletAddress = `0x${walletAddress.slice(2).toUpperCase()}`;
		await client.siwe.nonce();
		const { data: data2 } = await client.siwe.verify({
			message: siweMessage({ address: uppercaseWalletAddress }),
			signature: "valid_signature",
		});
		expect(data2?.success).toBe(true); // Should succeed with existing address

		const walletAddressesAfter = await (await auth.$context).adapter.findMany({
			model: "walletAddress",
			where: [{ field: "address", operator: "eq", value: walletAddress }],
		});
		expect(walletAddressesAfter.length).toBe(1); // Still only one wallet address entry
	});

	it("should reject duplicate wallet address entries", async () => {
		const { client, auth } = await getTestInstance(
			{
				plugins: [
					siwe({
						domain,
						async getNonce() {
							return "A1b2C3d4E5f6G7h8J";
						},
						async verifyMessage({ signature }) {
							// Mirrors the documented viem pattern: signature recovery only.
							return signature === "valid_signature";
						},
					}),
				],
			},
			{ clientOptions: { plugins: [siweClient()] } },
		);

		const testAddress = "0x000000000000000000000000000000000000dEaD";
		const testChainId = 1;

		// First user successfully creates account with wallet address
		await client.siwe.nonce();
		const firstUser = await client.siwe.verify({
			message: siweMessage(),
			signature: "valid_signature",
		});
		expect(firstUser.error).toBeNull();
		expect(firstUser.data?.success).toBe(true);

		// Verify wallet address record was created
		const walletAddresses: any[] = await (await auth.$context).adapter.findMany(
			{
				model: "walletAddress",
				where: [
					{ field: "address", operator: "eq", value: testAddress },
					{ field: "chainId", operator: "eq", value: testChainId },
				],
			},
		);
		expect(walletAddresses.length).toBe(1);
		expect(walletAddresses[0]?.address).toBe(testAddress);
		expect(walletAddresses[0]?.chainId).toBe(testChainId);
		expect(walletAddresses[0]?.isPrimary).toBe(true);

		// Second attempt with same address + chainId should use existing user
		await client.siwe.nonce();
		const secondUser = await client.siwe.verify({
			message: siweMessage(),
			signature: "valid_signature",
		});
		expect(secondUser.error).toBeNull();
		expect(secondUser.data?.success).toBe(true);
		expect(secondUser.data?.user.id).toBe(firstUser.data?.user.id); // Same user ID

		// Verify no duplicate wallet address records were created
		const walletAddressesAfter: any[] = await (
			await auth.$context
		).adapter.findMany({
			model: "walletAddress",
			where: [
				{ field: "address", operator: "eq", value: testAddress },
				{ field: "chainId", operator: "eq", value: testChainId },
			],
		});
		expect(walletAddressesAfter.length).toBe(1); // Still only one record

		// Verify total user count (should be only 1 user created)
		const allUsers: any[] = await (await auth.$context).adapter.findMany({
			model: "user",
		});
		const usersWithTestAddress = allUsers.filter((user) =>
			walletAddressesAfter.some((wa) => wa.userId === user.id),
		);
		expect(usersWithTestAddress.length).toBe(1); // Only one user should have this address
	});

	it("should support custom schema with mergeSchema", async () => {
		const { client, auth } = await getTestInstance(
			{
				logger: {
					level: "debug",
				},
				plugins: [
					siwe({
						domain,
						async getNonce() {
							return "A1b2C3d4E5f6G7h8J";
						},
						async verifyMessage({ signature }) {
							// Mirrors the documented viem pattern: signature recovery only.
							return signature === "valid_signature";
						},
						schema: {
							walletAddress: {
								modelName: "wallet_address",
								fields: {
									userId: "user_id",
									address: "wallet_address",
									chainId: "chain_id",
									isPrimary: "is_primary",
									createdAt: "created_at",
								},
							},
						},
					}),
				],
			},
			{ clientOptions: { plugins: [siweClient()] } },
		);

		const testAddress = "0x000000000000000000000000000000000000dEaD";
		const testChainId = 1;

		// Create account with custom schema
		await client.siwe.nonce();
		const result = await client.siwe.verify({
			message: siweMessage(),
			signature: "valid_signature",
		});
		expect(result.error).toBeNull();
		expect(result.data?.success).toBe(true);
		const context = await auth.$context;

		const walletAddresses: any[] = await context.adapter.findMany({
			model: "walletAddress",
			where: [
				{ field: "address", operator: "eq", value: testAddress },
				{ field: "chainId", operator: "eq", value: testChainId },
			],
		});
		expect(walletAddresses.length).toBe(1);
		expect(walletAddresses[0]?.address).toBe(testAddress);
		expect(walletAddresses[0]?.chainId).toBe(testChainId);
		expect(walletAddresses[0]?.isPrimary).toBe(true);
		expect(walletAddresses[0]?.userId).toBeDefined();
		expect(walletAddresses[0]?.createdAt).toBeDefined();
	});

	it("should allow same address on different chains for same user", async () => {
		const { client, auth } = await getTestInstance(
			{
				plugins: [
					siwe({
						domain,
						async getNonce() {
							return "A1b2C3d4E5f6G7h8J";
						},
						async verifyMessage({ signature }) {
							// Mirrors the documented viem pattern: signature recovery only.
							return signature === "valid_signature";
						},
					}),
				],
			},
			{ clientOptions: { plugins: [siweClient()] } },
		);

		const testAddress = "0x000000000000000000000000000000000000dEaD";
		const chainId1 = 1; // Ethereum
		const chainId2 = 137; // Polygon

		// First authentication on Ethereum
		await client.siwe.nonce();
		const ethereumAuth = await client.siwe.verify({
			message: siweMessage(),
			signature: "valid_signature",
		});
		expect(ethereumAuth.error).toBeNull();
		expect(ethereumAuth.data?.success).toBe(true);

		// Second authentication on Polygon with same address
		await client.siwe.nonce();
		const polygonAuth = await client.siwe.verify({
			message: siweMessage({ chainId: chainId2 }),
			signature: "valid_signature",
		});
		expect(polygonAuth.error).toBeNull();
		expect(polygonAuth.data?.success).toBe(true);
		expect(polygonAuth.data?.user.id).toBe(ethereumAuth.data?.user.id); // Same user

		// Verify both wallet address records exist
		const allWalletAddresses: any[] = await (
			await auth.$context
		).adapter.findMany({
			model: "walletAddress",
			where: [{ field: "address", operator: "eq", value: testAddress }],
		});
		expect(allWalletAddresses.length).toBe(2);

		const ethereumRecord = allWalletAddresses.find(
			(wa) => wa.chainId === chainId1,
		);
		const polygonRecord = allWalletAddresses.find(
			(wa) => wa.chainId === chainId2,
		);

		expect(ethereumRecord).toBeDefined();
		expect(polygonRecord).toBeDefined();
		expect(ethereumRecord?.isPrimary).toBe(true); // First address is primary
		expect(polygonRecord?.isPrimary).toBe(false); // Second address is not primary
		expect(ethereumRecord?.userId).toBe(polygonRecord?.userId); // Same user ID
	});

	/**
	 * The plugin must bind the signed message to the server-issued nonce,
	 * configured domain, address, and chain id — signature recovery alone (the
	 * documented viem `verifyMessage`) is not sufficient. Otherwise a valid
	 * signature the wallet previously produced (stale, for another domain, or
	 * over an arbitrary string) could be reused with a freshly minted nonce to
	 * mint a session.
	 */
	describe("message binding", () => {
		const setup = async () => {
			// Verifier mirrors the documented viem pattern: signature recovery
			// only, with no inspection of the message body.
			const { client, auth } = await getTestInstance(
				{
					plugins: [
						siwe({
							domain,
							async getNonce() {
								return NONCE;
							},
							async verifyMessage({ signature }) {
								return signature === "valid_signature";
							},
						}),
					],
				},
				{ clientOptions: { plugins: [siweClient()] } },
			);
			return { client, auth };
		};

		it("rejects a valid signature over a message with an unknown nonce", async () => {
			const { client } = await setup();
			await client.siwe.nonce();
			const { error } = await client.siwe.verify({
				message: siweMessage({ nonce: "SomeOtherNonce123" }),
				signature: "valid_signature",
			});
			expect(error?.status).toBe(401);
			expect(error?.code).toBe("UNAUTHORIZED_INVALID_OR_EXPIRED_NONCE");
		});

		it("rejects a message bound to a different domain", async () => {
			const { client } = await setup();
			await client.siwe.nonce();
			const { error } = await client.siwe.verify({
				message: siweMessage({ domain: "other.example.com" }),
				signature: "valid_signature",
			});
			expect(error?.status).toBe(401);
			expect(error?.code).toBe("UNAUTHORIZED_SIWE_MESSAGE_MISMATCH");
		});

		it("rejects a message with an invalid chain id", async () => {
			const { client } = await setup();
			await client.siwe.nonce();
			const { error } = await client.siwe.verify({
				message: siweMessage().replace("Chain ID: 1", "Chain ID: 0"),
				signature: "valid_signature",
			});
			expect(error?.status).toBe(401);
			expect(error?.code).toBe("UNAUTHORIZED_SIWE_MESSAGE_MISMATCH");
		});

		it("rejects an arbitrary (non-SIWE) message even with a valid signature", async () => {
			const { client } = await setup();
			await client.siwe.nonce();
			const { error } = await client.siwe.verify({
				message: "gm, please sign this to continue",
				signature: "valid_signature",
			});
			expect(error?.status).toBe(401);
			expect(error?.code).toBe("UNAUTHORIZED_SIWE_MESSAGE_MISMATCH");
		});

		it("rejects an expired SIWE message", async () => {
			const { client } = await setup();
			await client.siwe.nonce();
			const { error } = await client.siwe.verify({
				message: siweMessage({
					expirationTime: "2020-01-01T00:00:00.000Z",
				}),
				signature: "valid_signature",
			});
			expect(error?.status).toBe(401);
			expect(error?.code).toBe("UNAUTHORIZED_SIWE_MESSAGE_EXPIRED");
		});

		it("does not mint a session for an existing wallet user when an unrelated signature is reused", async () => {
			const { client, auth } = await setup();

			// The wallet user signs in normally, creating the wallet user.
			await client.siwe.nonce();
			const legit = await client.siwe.verify({
				message: siweMessage(),
				signature: "valid_signature",
			});
			expect(legit.data?.success).toBe(true);

			const ctx = await auth.$context;
			const sessionsBefore = await ctx.adapter.findMany({
				model: "session",
			});

			// A second request mints a fresh nonce and reuses a previously
			// produced signature over an unrelated message for the same wallet.
			await client.siwe.nonce();
			const secondAttempt = await client.siwe.verify({
				message: "Approve transfer of 1 ETH",
				signature: "valid_signature",
			});
			expect(secondAttempt.error?.status).toBe(401);
			expect(secondAttempt.data).toBeNull();

			const sessionsAfter = await ctx.adapter.findMany({ model: "session" });
			expect(sessionsAfter.length).toBe(sessionsBefore.length);
		});
	});

	describe("account.create.before veto handling", () => {
		it("rolls back new SIWE user and walletAddress when account.create.before returns false", async () => {
			const { auth, client } = await getTestInstance(
				{
					plugins: [
						siwe({
							domain,
							async getNonce() {
								return NONCE;
							},
							async verifyMessage({ signature }) {
								return signature === "valid_signature";
							},
						}),
					],
					databaseHooks: {
						account: {
							create: {
								async before(account) {
									if (account.providerId === "siwe") {
										return false;
									}
								},
							},
						},
					},
				},
				{
					disableTestUser: true,
					clientOptions: {
						plugins: [siweClient()],
					},
				},
			);

			await client.siwe.nonce();
			const res = await client.siwe.verify({
				message: siweMessage(),
				signature: "valid_signature",
			});

			expect(res.data).toBeNull();
			expect(res.error?.status).toBe(400);

			const ctx = await auth.$context;
			expect(await ctx.adapter.findMany({ model: "user" })).toHaveLength(0);
			expect(
				await ctx.adapter.findMany({ model: "walletAddress" }),
			).toHaveLength(0);
			expect(await ctx.adapter.findMany({ model: "account" })).toHaveLength(0);
			expect(await ctx.adapter.findMany({ model: "session" })).toHaveLength(0);
		});

		it("rolls back a new chain walletAddress for an existing user when account.create.before returns false", async () => {
			let vetoNewChain = false;
			const { auth, client } = await getTestInstance(
				{
					plugins: [
						siwe({
							domain,
							async getNonce() {
								return NONCE;
							},
							async verifyMessage({ signature }) {
								return signature === "valid_signature";
							},
						}),
					],
					databaseHooks: {
						account: {
							create: {
								async before(account) {
									if (vetoNewChain && account.providerId === "siwe") {
										return false;
									}
								},
							},
						},
					},
				},
				{
					disableTestUser: true,
					clientOptions: {
						plugins: [siweClient()],
					},
				},
			);

			// Initial sign-in on chain 1 succeeds
			await client.siwe.nonce();
			const first = await client.siwe.verify({
				message: siweMessage({ chainId: 1 }),
				signature: "valid_signature",
			});
			expect(first.data?.success).toBe(true);

			// Adding chain 137 is vetoed
			vetoNewChain = true;
			await client.siwe.nonce();
			const second = await client.siwe.verify({
				message: siweMessage({ chainId: 137 }),
				signature: "valid_signature",
			});
			expect(second.data).toBeNull();
			expect(second.error?.status).toBe(400);

			const ctx = await auth.$context;
			const wallets = await ctx.adapter.findMany<{ chainId: number }>({
				model: "walletAddress",
			});
			expect(wallets.map((w) => w.chainId)).toEqual([1]);
			const accounts = await ctx.adapter.findMany<{ accountId: string }>({
				model: "account",
			});
			expect(accounts).toHaveLength(1);
		});
	});

	/**
	 * @see https://www.rfc-editor.org/rfc/rfc2606.html#section-2
	 * @see https://www.rfc-editor.org/rfc/rfc6761.html#section-6.4
	 */
	it("ignores reserved placeholder email claims when anonymous is false and preserves wallet enrollment", async () => {
		const otherWallet = "0x1111111111111111111111111111111111111111";
		let nonceCounter = 0;
		const { client, auth } = await getTestInstance(
			{
				plugins: [
					siwe({
						domain,
						anonymous: false,
						async getNonce() {
							nonceCounter += 1;
							return `A1b2C3d4E5f6G7h8${nonceCounter}`;
						},
						async verifyMessage({ signature }) {
							return signature === "valid_signature";
						},
					}),
				],
			},
			{
				disableTestUser: true,
				clientOptions: {
					plugins: [siweClient()],
				},
			},
		);

		const targetPlaceholder = `${otherWallet.toLowerCase()}@siwe.placeholder.invalid`;
		const firstNonce = await client.siwe.nonce();
		const first = await client.siwe.verify({
			message: siweMessage({
				address: walletAddress,
				nonce: firstNonce.data!.nonce,
			}),
			signature: "valid_signature",
			email: targetPlaceholder,
		});

		expect(first.error).toBeNull();
		expect(first.data?.success).toBe(true);

		const ctx = await auth.$context;
		const claimedUser =
			await ctx.internalAdapter.findUserByEmail(targetPlaceholder);
		expect(claimedUser).toBeNull();

		const ownUser = await ctx.internalAdapter.findUserByEmail(
			`${walletAddress.toLowerCase()}@siwe.placeholder.invalid`,
		);
		expect(ownUser).not.toBeNull();
		const ownWallet = await ctx.adapter.findOne<{
			userId: string;
			address: string;
		}>({
			model: "walletAddress",
			where: [{ field: "address", operator: "eq", value: walletAddress }],
		});
		expect(ownWallet?.userId).toBe(ownUser?.user.id);

		// The second wallet can still enroll with its own wallet-derived placeholder.
		const secondNonce = await client.siwe.nonce();
		const second = await client.siwe.verify({
			message: siweMessage({
				address: otherWallet,
				nonce: secondNonce.data!.nonce,
			}),
			signature: "valid_signature",
			email: targetPlaceholder,
		});
		expect(second.error).toBeNull();
		expect(second.data?.success).toBe(true);
		const otherUser =
			await ctx.internalAdapter.findUserByEmail(targetPlaceholder);
		expect(otherUser).not.toBeNull();
		expect(otherUser?.user.id).not.toBe(ownUser?.user.id);
		const enrolledOtherWallet = await ctx.adapter.findOne<{
			userId: string;
			address: string;
		}>({
			model: "walletAddress",
			where: [{ field: "address", operator: "eq", value: otherWallet }],
		});
		expect(enrolledOtherWallet?.userId).toBe(otherUser?.user.id);
	});
});
