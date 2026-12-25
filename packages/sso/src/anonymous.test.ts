import { betterFetch } from "@better-fetch/fetch";
import { anonymousClient } from "better-auth/client/plugins";
import { anonymous } from "better-auth/plugins";
import { getTestInstance } from "better-auth/test";
import { OAuth2Server } from "oauth2-mock-server";
import { afterAll, describe, expect, it, vi } from "vitest";
import { sso } from ".";
import { ssoClient } from "./client";

describe("OIDC SSO sign-in from an anonymous session", async () => {
	const idp = new OAuth2Server();
	await idp.issuer.keys.generate("RS256");
	await idp.start(undefined, "127.0.0.1");
	const issuer = idp.issuer.url!;
	const profile = {
		sub: "sso-guest",
		email: "guest@sso-guest.com",
		email_verified: true,
		name: "Guest User",
	};
	idp.service.on("beforeTokenSigning", (token) => {
		Object.assign(token.payload, profile);
	});
	idp.service.on("beforeUserinfo", (userInfoResponse) => {
		userInfoResponse.body = profile;
		userInfoResponse.statusCode = 200;
	});
	afterAll(async () => {
		await idp.stop().catch(() => {});
	});

	async function signInFromGuest({
		callbackPath,
		dropSessionCookie = false,
	}: {
		callbackPath: string;
		dropSessionCookie?: boolean;
	}) {
		const onLinkAccount = vi.fn();
		const { auth, client, signInWithTestUser, customFetchImpl, cookieSetter } =
			await getTestInstance(
				{
					trustedOrigins: [issuer],
					plugins: [
						anonymous({ onLinkAccount }),
						sso(
							callbackPath === "/sso/callback"
								? { redirectURI: callbackPath }
								: undefined,
						),
					],
				},
				{ clientOptions: { plugins: [anonymousClient(), ssoClient()] } },
			);
		const { headers: adminHeaders } = await signInWithTestUser();
		await auth.api.registerSSOProvider({
			body: {
				issuer,
				domain: "sso-guest.com",
				providerId: "guest",
				oidcConfig: {
					clientId: "guest",
					clientSecret: "guest",
					authorizationEndpoint: `${issuer}/authorize`,
					tokenEndpoint: `${issuer}/token`,
					jwksEndpoint: `${issuer}/jwks`,
					discoveryEndpoint: `${issuer}/.well-known/openid-configuration`,
					mapping: {
						email: "email",
						emailVerified: "email_verified",
						name: "name",
					},
				},
			},
			headers: adminHeaders,
		});

		const guestHeaders = new Headers();
		const guest = await client.signIn.anonymous({
			fetchOptions: { onSuccess: cookieSetter(guestHeaders) },
		});
		const stateHeaders = new Headers();
		const res = await client.signIn.sso({
			providerId: "guest",
			callbackURL: "/dashboard",
			fetchOptions: {
				headers: guestHeaders,
				throw: true,
				onSuccess: cookieSetter(stateHeaders),
			},
		});
		let callbackURL = "";
		await betterFetch(res.url, {
			method: "GET",
			redirect: "manual",
			onError(context) {
				callbackURL = context.response.headers.get("location") || "";
			},
		});
		expect(new URL(callbackURL).pathname).toBe(`/api/auth${callbackPath}`);

		const cookies = [stateHeaders.get("cookie")];
		if (!dropSessionCookie) cookies.push(guestHeaders.get("cookie"));
		const sessionHeaders = new Headers();
		let location = "";
		await betterFetch(callbackURL, {
			method: "GET",
			customFetchImpl,
			headers: { cookie: cookies.join("; ") },
			onError(context) {
				location = context.response.headers.get("location") || "";
				cookieSetter(sessionHeaders)(context);
			},
		});
		expect(location).toBe("/dashboard");

		const session = await client.getSession({
			fetchOptions: { headers: sessionHeaders },
		});
		expect(session.data?.user.email).toBe(profile.email);
		const { internalAdapter } = await auth.$context;
		const guestId = guest.data!.user.id;
		return {
			onLinkAccount,
			guestId,
			userId: session.data!.user.id,
			guestAfterSignIn: await internalAdapter.findUserById(guestId),
		};
	}

	it.each([
		{ name: "the provider callback", callbackPath: "/sso/callback/guest" },
		{ name: "the shared callback", callbackPath: "/sso/callback" },
		{
			name: "a callback without the session cookie",
			callbackPath: "/sso/callback/guest",
			dropSessionCookie: true,
		},
	])("links the anonymous account through $name", async (options) => {
		const { onLinkAccount, guestId, userId, guestAfterSignIn } =
			await signInFromGuest(options);

		expect(onLinkAccount).toHaveBeenCalledOnce();
		expect(onLinkAccount.mock.calls[0]![0]).toMatchObject({
			anonymousUser: { user: { id: guestId } },
			newUser: { user: { id: userId } },
		});
		expect(guestAfterSignIn).toBeNull();
	});
});
