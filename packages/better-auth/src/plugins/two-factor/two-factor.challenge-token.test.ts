import { createHMAC } from "@better-auth/utils/hmac";
import { createOTP } from "@better-auth/utils/otp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseSetCookieHeader } from "../../cookies";
import { symmetricDecrypt } from "../../crypto";
import { convertSetCookieToCookie } from "../../test-utils/headers";
import { getTestInstance } from "../../test-utils/test-instance";
import type { Session, User } from "../../types";
import { DEFAULT_SECRET } from "../../utils/constants";
import { bearer } from "../bearer";
import type { TWO_FACTOR_ERROR_CODES, TwoFactorOptions } from ".";
import { twoFactor, twoFactorClient } from ".";
import { createChallengeToken, parseChallengeToken } from "./challenge-token";
import { DEFAULT_TWO_FACTOR_ALLOWED_ATTEMPTS } from "./constant";
import type { TwoFactorTable } from "./types";

const DAY_MS = 24 * 60 * 60 * 1000;

interface TwoFactorRedirect {
	twoFactorRedirect: boolean;
	twoFactorMethods: string[];
	challengeToken?: string;
}

async function setup(options?: TwoFactorOptions) {
	const sentCodes: string[] = [];
	const onTwoFactorRedirect = vi.fn();
	const instance = await getTestInstance(
		{
			secret: DEFAULT_SECRET,
			plugins: [
				twoFactor({
					returnChallengeToken: true,
					otpOptions: {
						sendOTP({ otp }) {
							sentCodes.push(otp);
						},
					},
					...options,
				}),
				bearer(),
			],
		},
		{ clientOptions: { plugins: [twoFactorClient({ onTwoFactorRedirect })] } },
	);
	const { auth, db, testUser, signInWithTestUser } = instance;
	const { headers } = await signInWithTestUser();
	const user = await db.findOne<User>({
		model: "user",
		where: [{ field: "email", value: testUser.email }],
	});
	const userId = user!.id;
	const enrollment = await auth.api.enableTwoFactor({
		body: { password: testUser.password },
		headers,
	});
	if (enrollment.method !== "totp") {
		throw new Error("expected totp enrollment");
	}
	const row = await db.findOne<TwoFactorTable>({
		model: "twoFactor",
		where: [{ field: "userId", value: userId }],
	});
	const secret = await symmetricDecrypt({
		key: DEFAULT_SECRET,
		data: row!.secret,
	});
	await auth.api.verifyTOTP({
		body: { code: await createOTP(secret).totp() },
		headers,
	});

	async function startSignIn(rememberMe?: boolean) {
		const response = await auth.api.signInEmail({
			body: {
				email: testUser.email,
				password: testUser.password,
				rememberMe,
			},
			asResponse: true,
		});
		expect(response.status).toBe(200);
		const body = (await response.json()) as TwoFactorRedirect;
		expect(body.twoFactorRedirect).toBe(true);
		return { body, cookies: convertSetCookieToCookie(response.headers) };
	}

	async function startChallenge(rememberMe?: boolean) {
		const { body } = await startSignIn(rememberMe);
		expect(body.challengeToken).toEqual(expect.any(String));
		return body.challengeToken!;
	}

	return {
		...instance,
		userId,
		sentCodes,
		onTwoFactorRedirect,
		backupCodes: enrollment.backupCodes,
		totp: () => createOTP(secret).totp(),
		startSignIn,
		startChallenge,
	};
}

async function expectError(
	response: Response,
	status: number,
	code: keyof typeof TWO_FACTOR_ERROR_CODES,
) {
	expect(response.status).toBe(status);
	expect(await response.json()).toMatchObject({ code });
}

/**
 * @see https://github.com/better-auth/better-auth/issues/12104
 */
describe("two-factor challenge token", async () => {
	const {
		auth,
		client,
		db,
		userId,
		testUser,
		totp,
		backupCodes,
		sentCodes,
		onTwoFactorRedirect,
		startSignIn,
		startChallenge,
	} = await setup({
		accountLockout: { enabled: false },
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	async function getSessionRow(token: string) {
		const session = await db.findOne<Session>({
			model: "session",
			where: [{ field: "token", value: token }],
		});
		expect(session).not.toBeNull();
		return session!;
	}

	it("completes sign-in with TOTP and no cookies", async () => {
		const challengeToken = await startChallenge();
		const response = await auth.api.verifyTOTP({
			body: { code: await totp(), challengeToken },
			asResponse: true,
		});
		expect(response.status).toBe(200);
		const { token, user } = (await response.json()) as {
			token: string;
			user: User;
		};
		expect(user.id).toBe(userId);
		expect((await getSessionRow(token)).userId).toBe(userId);

		const session = await auth.api.getSession({
			headers: new Headers({
				authorization: `Bearer ${response.headers.get("set-auth-token")}`,
			}),
		});
		expect(session?.user.id).toBe(userId);
	});

	it("sends and verifies an OTP with no cookies", async () => {
		const challengeToken = await startChallenge();
		const sentBefore = sentCodes.length;
		await auth.api.sendTwoFactorOTP({ body: { challengeToken } });
		expect(sentCodes).toHaveLength(sentBefore + 1);

		const result = await auth.api.verifyTwoFactorOTP({
			body: { code: sentCodes.at(-1)!, challengeToken },
		});
		expect((await getSessionRow(result.token)).userId).toBe(userId);
	});

	it("completes sign-in with a backup code and no cookies", async () => {
		const challengeToken = await startChallenge();
		const result = await auth.api.verifyBackupCode({
			body: { code: backupCodes[0]!, challengeToken },
		});
		expect((await getSessionRow(result.token!)).userId).toBe(userId);
	});

	it("passes the token to onTwoFactorRedirect and accepts it over HTTP", async () => {
		onTwoFactorRedirect.mockClear();
		await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
		});
		expect(onTwoFactorRedirect).toHaveBeenCalledExactlyOnceWith({
			twoFactorMethods: ["totp", "otp"],
			challengeToken: expect.any(String),
		});
		const { challengeToken } = onTwoFactorRedirect.mock.calls[0]![0];
		const { data } = await client.twoFactor.verifyTotp({
			code: await totp(),
			challengeToken,
		});
		expect(data?.user.id).toBe(userId);
	});

	it("can be used only once, together with the cookie", async () => {
		const { body, cookies } = await startSignIn();
		const challengeToken = body.challengeToken!;
		await auth.api.verifyTOTP({
			body: { code: await totp(), challengeToken },
		});

		await expectError(
			await auth.api.verifyTOTP({
				body: { code: await totp(), challengeToken },
				asResponse: true,
			}),
			401,
			"INVALID_CHALLENGE_TOKEN",
		);
		await expectError(
			await auth.api.verifyTOTP({
				body: { code: await totp() },
				headers: cookies,
				asResponse: true,
			}),
			401,
			"INVALID_TWO_FACTOR_COOKIE",
		);
	});

	it("shares the attempt budget with the cookie", async () => {
		const { body, cookies } = await startSignIn();
		const challengeToken = body.challengeToken!;
		for (let i = 0; i < DEFAULT_TWO_FACTOR_ALLOWED_ATTEMPTS; i++) {
			await expectError(
				await auth.api.verifyTOTP({
					body:
						i % 2 === 0
							? { code: "000000", challengeToken }
							: { code: "000000" },
					headers: i % 2 === 0 ? undefined : cookies,
					asResponse: true,
				}),
				401,
				"INVALID_CODE",
			);
		}
		await expectError(
			await auth.api.verifyTOTP({
				body: { code: await totp(), challengeToken },
				asResponse: true,
			}),
			400,
			"TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE",
		);
		await expectError(
			await auth.api.verifyTOTP({
				body: { code: await totp(), challengeToken },
				asResponse: true,
			}),
			401,
			"INVALID_CHALLENGE_TOKEN",
		);
	});

	it("rejects an expired token", async () => {
		const challengeToken = await startChallenge();
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 10 * 60 * 1000 + 1000);
		await expectError(
			await auth.api.verifyTOTP({
				body: { code: await totp(), challengeToken },
				asResponse: true,
			}),
			401,
			"INVALID_CHALLENGE_TOKEN",
		);
	});

	it("rejects malformed and tampered tokens", async () => {
		const challengeToken = await startChallenge();
		const [identifier, remember, signature] = challengeToken.split(".");
		// What the two-factor cookie carries: a signature over the bare identifier.
		const cookieSignature = await createHMAC("SHA-256", "base64urlnopad").sign(
			DEFAULT_SECRET,
			identifier!,
		);
		for (const invalid of [
			"",
			identifier!,
			`${identifier}.${remember}`,
			`${identifier}.0.${signature}`,
			`${identifier}.${remember}.***`,
			`${identifier}.${remember}.${cookieSignature}`,
			`${challengeToken}.extra`,
		]) {
			await expectError(
				await auth.api.verifyTOTP({
					body: { code: await totp(), challengeToken: invalid },
					asResponse: true,
				}),
				401,
				"INVALID_CHALLENGE_TOKEN",
			);
		}
		// The challenge itself is still live.
		const result = await auth.api.verifyTOTP({
			body: { code: await totp(), challengeToken },
		});
		expect(result.user.id).toBe(userId);
	});

	it("does not fall back to a valid cookie when the token is invalid", async () => {
		const { cookies } = await startSignIn();
		await expectError(
			await auth.api.verifyTOTP({
				body: { code: await totp(), challengeToken: "invalid" },
				headers: cookies,
				asResponse: true,
			}),
			401,
			"INVALID_CHALLENGE_TOKEN",
		);
	});

	it("completes the named sign-in when the request carries another session", async () => {
		const other = await auth.api.signUpEmail({
			body: {
				email: "other@test.com",
				password: "other-password",
				name: "Other",
			},
		});
		const challengeToken = await startChallenge();
		const result = await auth.api.verifyTOTP({
			body: { code: await totp(), challengeToken },
			headers: new Headers({ authorization: `Bearer ${other.token}` }),
		});
		expect(result.user.id).toBe(userId);
		expect(result.token).not.toBe(other.token);
		expect((await getSessionRow(result.token)).userId).toBe(userId);
	});

	it.each([
		{ rememberMe: false, persistent: false },
		{ rememberMe: true, persistent: true },
		{ rememberMe: undefined, persistent: true },
	])(
		"keeps rememberMe: $rememberMe without its cookie",
		async ({ rememberMe, persistent }) => {
			const challengeToken = await startChallenge(rememberMe);
			const response = await auth.api.verifyTOTP({
				body: { code: await totp(), challengeToken },
				asResponse: true,
			});
			const { token } = (await response.json()) as { token: string };
			const session = await getSessionRow(token);
			const lifetime = new Date(session.expiresAt).getTime() - Date.now();
			expect(lifetime > 2 * DAY_MS).toBe(persistent);

			const setCookies = parseSetCookieHeader(
				response.headers.get("set-cookie") ?? "",
			);
			const sessionCookie = setCookies.get("better-auth.session_token");
			expect(sessionCookie?.value).toBeTruthy();
			expect(sessionCookie?.["max-age"] !== undefined).toBe(persistent);
			expect(setCookies.has("better-auth.dont_remember")).toBe(!persistent);
		},
	);
});

/**
 * @see https://github.com/better-auth/better-auth/issues/12104
 */
describe("two-factor challenge token disabled", async () => {
	const {
		auth,
		client,
		onTwoFactorRedirect,
		testUser,
		totp,
		startSignIn,
		userId,
	} = await setup({
		returnChallengeToken: undefined,
	});

	it("passes no challengeToken property to onTwoFactorRedirect", async () => {
		onTwoFactorRedirect.mockClear();
		await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
		});
		expect(onTwoFactorRedirect).toHaveBeenCalledOnce();
		const context = onTwoFactorRedirect.mock.calls[0]![0];
		expect(context.twoFactorMethods).toEqual(["totp", "otp"]);
		expect(context).not.toHaveProperty("challengeToken");
	});

	it("does not return a token by default", async () => {
		const { body } = await startSignIn();
		expect(body).toEqual({
			twoFactorRedirect: true,
			twoFactorMethods: ["totp", "otp"],
		});
	});

	it("ignores a validly signed token", async () => {
		const { cookies } = await startSignIn();
		const identifier = decodeURIComponent(
			cookies.get("cookie")!.match(/two_factor=([^;]+)/)![1]!,
		).split(".")[0]!;
		const challengeToken = await createChallengeToken(DEFAULT_SECRET, {
			identifier,
			dontRememberMe: false,
		});
		await expectError(
			await auth.api.verifyTOTP({
				body: { code: await totp(), challengeToken },
				asResponse: true,
			}),
			401,
			"INVALID_TWO_FACTOR_COOKIE",
		);
		// The same challenge works through the cookie.
		const result = await auth.api.verifyTOTP({
			body: { code: await totp() },
			headers: cookies,
		});
		expect(result.user.id).toBe(userId);
	});
});

describe("challenge token format", () => {
	it("round-trips and is bound to the secret", async () => {
		const challenge = { identifier: "2fa-a_b-c", dontRememberMe: true };
		const token = await createChallengeToken("secret-a", challenge);
		expect(await parseChallengeToken("secret-a", token)).toEqual(challenge);
		expect(await parseChallengeToken("secret-b", token)).toBeNull();
	});
});
