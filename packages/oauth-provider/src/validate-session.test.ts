import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import { describe, expect, it } from "vitest";
import { oauthProvider } from "./oauth";

const baseURL = "http://localhost:3000";
const redirectURI = "https://client.example.com/callback";

describe("sign-in during an authorization request", async () => {
	// Lets a test make a plugin reject every session.
	let rejectSessions = false;
	const { auth, signInWithTestUser, testUser } = await getTestInstance({
		baseURL,
		plugins: [
			jwt(),
			oauthProvider({ loginPage: "/login", consentPage: "/consent" }),
			{ id: "session-gate", validateSession: () => !rejectSessions },
		],
	});
	const { headers } = await signInWithTestUser();
	const oauthClient = await auth.api.adminCreateOAuthClient({
		headers,
		body: { redirect_uris: [redirectURI], skip_consent: true },
	});

	/** Starts an authorization request signed out, then signs in from the login page. */
	async function signInFromLoginPage() {
		const query = new URLSearchParams({
			client_id: oauthClient.client_id,
			redirect_uri: redirectURI,
			response_type: "code",
			scope: "openid",
			state: "continuation",
			code_challenge: "a".repeat(43),
			code_challenge_method: "S256",
		});
		const authorize = await auth.handler(
			new Request(`${baseURL}/api/auth/oauth2/authorize?${query}`),
		);
		const login = new URL(authorize.headers.get("location") ?? "", baseURL);
		expect(login.pathname).toBe("/login");

		const signIn = await auth.handler(
			new Request(`${baseURL}/api/auth/sign-in/email`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					email: testUser.email,
					password: testUser.password,
					oauth_query: login.searchParams.toString(),
				}),
			}),
		);
		expect(signIn.status).toBe(200);
		return (await signIn.json()) as { token?: string; url?: string };
	}

	it("continues the authorization request with the new session", async () => {
		const body = await signInFromLoginPage();

		const callback = new URL(body.url ?? "", baseURL);
		expect(`${callback.origin}${callback.pathname}`).toBe(redirectURI);
		expect(callback.searchParams.get("code")).toEqual(expect.any(String));
	});

	it("does not continue with a session a plugin rejects", async () => {
		rejectSessions = true;
		try {
			const body = await signInFromLoginPage();

			expect(body.token).toEqual(expect.any(String));
			expect(body.url).toBeUndefined();
		} finally {
			rejectSessions = false;
		}
	});
});
