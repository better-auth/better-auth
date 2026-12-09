import type { BetterAuthOptions } from "@better-auth/core";
import { betterFetch } from "@better-fetch/fetch";
import { OAuth2Server } from "oauth2-mock-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createEmailVerificationToken } from "../api";
import { applySetCookies, parseSetCookieHeader } from "../cookies/cookie-utils";
import { getTestInstance } from "../test-utils/test-instance";
import { admin } from "./admin";
import { genericOAuth } from "./generic-oauth";
import { multiSession } from "./multi-session";
import { oauthPopup } from "./oauth-popup";
import { twoFactor } from "./two-factor";

const secretA = {
	version: 1,
	value: "secret-a-that-is-at-least-32-chars-long",
};
const secretB = {
	version: 2,
	value: "secret-b-that-is-at-least-32-chars-long",
};
const unknownSecret = {
	version: 3,
	value: "secret-c-that-is-at-least-32-chars-long",
};

/** Turn a response's `Set-Cookie` headers into request headers. */
function cookiesFrom(response: Response, headers = new Headers()) {
	applySetCookies(headers, response.headers.getSetCookie());
	return headers;
}

/**
 * One instance signs with `secretA`, one has rotated to `secretB` while
 * keeping `secretA`, one has dropped `secretA`, and one only knows a secret
 * the others never configured. They share a database.
 */
async function createRotation<O extends Partial<BetterAuthOptions>>(
	options: () => O = () => ({}) as O,
) {
	const before = await getTestInstance({ ...options(), secrets: [secretA] });
	const shared = (secrets: Array<{ version: number; value: string }>) =>
		getTestInstance(
			{
				...options(),
				database: (before.auth.options as BetterAuthOptions).database,
				secrets,
			},
			{ disableTestUser: true },
		);
	return {
		before,
		rotated: await shared([secretB, secretA]),
		dropped: await shared([secretB]),
		unknown: await shared([unknownSecret]),
	};
}

/**
 * @see https://github.com/better-auth/better-auth/issues/12636
 */
describe("secret rotation for plugin values", () => {
	it("accepts a bearer token an earlier secret signed and hands back a re-signed one", async () => {
		const { before, rotated, dropped, unknown } = await createRotation();
		const body = {
			email: before.testUser.email,
			password: before.testUser.password,
		};
		const signIn = await before.auth.api.signInEmail({
			body,
			asResponse: true,
		});
		const token = signIn.headers.get("set-auth-token");

		const response = await rotated.auth.api.getSession({
			headers: new Headers({ authorization: `Bearer ${token}` }),
			asResponse: true,
		});
		expect((await response.json())?.user.email).toBe(before.testUser.email);
		const renewed = response.headers.get("set-auth-token");
		expect(renewed).toBeTruthy();
		expect(renewed).not.toBe(token);
		const afterRemoval = await dropped.auth.api.getSession({
			headers: new Headers({ authorization: `Bearer ${renewed}` }),
		});
		expect(afterRemoval?.user.email).toBe(before.testUser.email);

		const unknownSignIn = await unknown.auth.api.signInEmail({
			body,
			asResponse: true,
		});
		await expect(
			rotated.auth.api.getSession({
				headers: new Headers({
					authorization: `Bearer ${unknownSignIn.headers.get("set-auth-token")}`,
				}),
			}),
		).resolves.toBeNull();
	});

	describe("two-factor", () => {
		let otp = "";
		const options = () => ({
			plugins: [
				twoFactor({
					otpOptions: {
						sendOTP({ otp: code }) {
							otp = code;
						},
					},
				}),
			],
		});

		async function startTwoFactor() {
			const rotation = await createRotation(options);
			const { before } = rotation;
			const body = {
				email: before.testUser.email,
				password: before.testUser.password,
			};
			const { headers } = await before.signInWithTestUser();
			await before.auth.api.enableTwoFactor({
				body: { password: body.password, method: "otp" },
				headers,
			});
			const signIn = await before.auth.api.signInEmail({
				body,
				asResponse: true,
			});
			return { ...rotation, body, challenge: cookiesFrom(signIn) };
		}

		it("accepts a sign-in challenge an earlier secret signed", async () => {
			const { rotated, unknown, body, challenge } = await startTwoFactor();

			await rotated.auth.api.sendTwoFactorOTP({
				headers: challenge,
				body: {},
			});
			const verified = await rotated.auth.api.verifyTwoFactorOTP({
				headers: challenge,
				body: { code: otp },
				asResponse: true,
			});
			expect(verified.status).toBe(200);

			const unknownSignIn = await unknown.auth.api.signInEmail({
				body,
				asResponse: true,
			});
			const rejected = await rotated.auth.api.sendTwoFactorOTP({
				headers: cookiesFrom(unknownSignIn),
				body: {},
				asResponse: true,
			});
			expect(rejected.status).toBe(401);
		});

		it("trusts a device an earlier secret marked as trusted", async () => {
			const { before, rotated, dropped, unknown, body, challenge } =
				await startTwoFactor();
			await before.auth.api.sendTwoFactorOTP({ headers: challenge, body: {} });
			const verified = await before.auth.api.verifyTwoFactorOTP({
				headers: challenge,
				body: { code: otp, trustDevice: true },
				asResponse: true,
			});
			const trustDevice = parseSetCookieHeader(
				verified.headers.get("set-cookie") || "",
			).get("better-auth.trust_device")?.value;
			expect(trustDevice).toBeTruthy();
			const cookie = `better-auth.trust_device=${trustDevice}`;

			// A rejected signature leaves the trust record in place, so check the
			// unknown secret before a successful sign-in replaces the record.
			const untrusted = await unknown.auth.api.signInEmail({
				body,
				headers: new Headers({ cookie }),
				asResponse: true,
			});
			expect((await untrusted.json()).twoFactorRedirect).toBe(true);

			const signIn = await rotated.auth.api.signInEmail({
				body,
				headers: new Headers({ cookie }),
				asResponse: true,
			});
			const signedIn = await signIn.json();
			expect(signedIn.twoFactorRedirect).toBeUndefined();
			expect(signedIn.token).toBeTruthy();

			// The sign-in renews the trusted device with the current secret, so it
			// stays trusted once the earlier secret is removed.
			const renewed = parseSetCookieHeader(
				signIn.headers.get("set-cookie") || "",
			).get("better-auth.trust_device")?.value;
			expect(renewed).toBeTruthy();
			expect(renewed).not.toBe(trustDevice);
			const renewedSignIn = await dropped.auth.api.signInEmail({
				body,
				headers: new Headers({ cookie: `better-auth.trust_device=${renewed}` }),
				asResponse: true,
			});
			const renewedSignedIn = await renewedSignIn.json();
			expect(renewedSignedIn.twoFactorRedirect).toBeUndefined();
			expect(renewedSignedIn.token).toBeTruthy();
		});
	});

	it("lists, and signs out of, every device session an earlier secret signed", async () => {
		const { before, rotated } = await createRotation(() => ({
			plugins: [multiSession()],
		}));
		const second = { email: "second@test.com", password: "password1234" };
		await before.auth.api.signUpEmail({
			body: { ...second, name: "second" },
		});
		const headers = new Headers();
		for (const body of [
			{ email: before.testUser.email, password: before.testUser.password },
			second,
		]) {
			cookiesFrom(
				await before.auth.api.signInEmail({ body, headers, asResponse: true }),
				headers,
			);
		}

		const sessions = await rotated.auth.api.listDeviceSessions({ headers });
		expect(sessions.map(({ user }) => user.email).sort()).toEqual(
			[before.testUser.email, second.email].sort(),
		);

		await rotated.auth.api.signOut({ headers });
		const ctx = await rotated.auth.$context;
		for (const { session } of sessions) {
			await expect(
				ctx.internalAdapter.findSession(session.token),
			).resolves.toBeNull();
		}
	});

	it("ends an impersonation an earlier secret started", async () => {
		const { before, rotated } = await createRotation(() => ({
			plugins: [admin()],
		}));
		const ctx = await before.auth.$context;
		const { user: adminUser } = await before.signInWithTestUser();
		await ctx.internalAdapter.updateUser(adminUser.id, { role: "admin" });
		const { headers } = await before.signInWithTestUser();
		const target = await before.auth.api.signUpEmail({
			body: { email: "target@test.com", password: "password1234", name: "t" },
		});
		const impersonation = await before.auth.api.impersonateUser({
			body: { userId: target.user.id },
			headers,
			asResponse: true,
		});

		const stopped = await rotated.auth.api.stopImpersonating({
			headers: cookiesFrom(impersonation, new Headers(headers)),
			asResponse: true,
		});
		expect(stopped.status).toBe(200);
		expect((await stopped.json()).user.id).toBe(adminUser.id);
	});

	it("verifies an email link an earlier secret signed", async () => {
		const { before, rotated } = await createRotation(() => ({
			emailVerification: { sendVerificationEmail: async () => {} },
		}));
		const email = before.testUser.email;

		const verified = await rotated.auth.api.verifyEmail({
			query: {
				token: await createEmailVerificationToken(secretA.value, email),
			},
		});
		expect(verified?.status).toBe(true);

		await expect(
			rotated.auth.api.verifyEmail({
				query: {
					token: await createEmailVerificationToken(
						secretA.value,
						email,
						undefined,
						-60,
					),
				},
			}),
		).rejects.toMatchObject({ body: { code: "TOKEN_EXPIRED" } });
		await expect(
			rotated.auth.api.verifyEmail({
				query: {
					token: await createEmailVerificationToken(unknownSecret.value, email),
				},
			}),
		).rejects.toMatchObject({ body: { code: "INVALID_TOKEN" } });
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/12636
 */
describe("secret rotation for an OAuth popup sign-in", async () => {
	const origin = "http://localhost:3000";
	const server = new OAuth2Server();
	await server.start();
	const port = Number(server.issuer.url?.split(":")[2]!);
	beforeAll(async () => {
		await server.issuer.keys.generate("RS256");
		server.service.on("beforeTokenSigning", (token) => {
			if (token.payload.aud) token.payload.sub = "rotation";
		});
		server.service.on("beforeUserinfo", (userInfoResponse) => {
			userInfoResponse.body = {
				email: "rotation@test.com",
				name: "Rotation",
				sub: "rotation",
				email_verified: true,
			};
			userInfoResponse.statusCode = 200;
		});
	});
	afterAll(async () => {
		await server.stop();
	});

	const options = () => ({
		baseURL: origin,
		plugins: [
			genericOAuth({
				config: [
					{
						providerId: "test",
						discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
						clientId: "test-client-id",
						clientSecret: "test-client-secret",
						pkce: true,
					},
				],
			}),
			oauthPopup(),
		],
	});

	type Instance = Pick<
		Awaited<ReturnType<typeof getTestInstance>>,
		"customFetchImpl"
	>;
	async function runFlow(start: Instance, callback: Instance) {
		const startRes = await start.customFetchImpl(
			`${origin}/api/auth/oauth-popup/start?provider=test` +
				`&popupOrigin=${encodeURIComponent(origin)}&popupNonce=n1` +
				`&callbackURL=${encodeURIComponent(`${origin}/dashboard`)}`,
			{ method: "GET", redirect: "manual" },
		);
		let providerCallback = "";
		await betterFetch(startRes.headers.get("location") || "", {
			method: "GET",
			redirect: "manual",
			onError(context) {
				providerCallback = context.response.headers.get("location") || "";
			},
		});
		return callback.customFetchImpl(providerCallback, {
			method: "GET",
			headers: cookiesFrom(startRes),
			redirect: "manual",
		});
	}

	it("completes a sign-in an earlier secret started", async () => {
		const { before, rotated, unknown } = await createRotation(options);

		const completed = await runFlow(before, rotated);
		expect(completed.status).toBe(200);
		const page = await completed.text();
		expect(page).toContain("postMessage");
		expect(page).not.toContain("state_mismatch");
		const sessionToken = parseSetCookieHeader(
			completed.headers.get("set-cookie") || "",
		).get("better-auth.session_token")?.value;
		expect(sessionToken).toBeTruthy();

		// Neither the state cookie nor the popup marker verifies, so the
		// callback redirects with the state error instead of completing.
		const rejected = await runFlow(unknown, rotated);
		expect(rejected.status).toBe(302);
		expect(rejected.headers.get("location")).toContain("error=state_mismatch");
	});
});
