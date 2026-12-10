import type { BetterAuthOptions, SecretConfig } from "@better-auth/core";
import { makeSignature } from "better-auth/crypto";
import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import { describe, expect, it } from "vitest";
import { oauthProvider } from "./oauth";
import {
	canonicalizeOAuthQueryParams,
	setSignedOAuthQueryParameterNames,
	signedQueryIssuedAtParam,
} from "./signed-query";
import { verifyOAuthQueryParams } from "./utils";

const baseURL = "http://localhost:3000";
const redirectURI = "https://client.example.com/callback";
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

const rotatedConfig: SecretConfig = {
	keys: new Map([
		[secretB.version, secretB.value],
		[secretA.version, secretA.value],
	]),
	currentVersion: secretB.version,
};

async function signQuery(clientId: string, secret: string) {
	const params = new URLSearchParams();
	params.set("client_id", clientId);
	params.set("redirect_uri", redirectURI);
	params.set("response_type", "code");
	params.set("scope", "openid");
	params.set("state", "rotation-state");
	params.set("exp", String(Math.floor(Date.now() / 1000) + 600));
	params.set(signedQueryIssuedAtParam, String(Date.now()));
	setSignedOAuthQueryParameterNames(params);
	params.set(
		"sig",
		await makeSignature(
			canonicalizeOAuthQueryParams(params).toString(),
			secret,
		),
	);
	return params.toString();
}

const plugins = () => [
	jwt(),
	oauthProvider({
		loginPage: "/login",
		consentPage: "/consent",
		allowPublicClientPrelogin: true,
	}),
];

/** Settle to the response, whether the endpoint returned or threw an `APIError`. */
async function settle(
	call: Promise<Response>,
): Promise<{ status: number; body: Record<string, unknown> }> {
	try {
		const response = await call;
		return { status: response.status, body: await response.json() };
	} catch (error) {
		const { statusCode, body } = error as {
			statusCode: number;
			body: Record<string, unknown>;
		};
		return { status: statusCode, body };
	}
}

/**
 * One instance signs with `secretA`, one has rotated to `secretB` while
 * keeping `secretA`. They share a database.
 */
async function setup() {
	const before = await getTestInstance({
		baseURL,
		plugins: plugins(),
		secrets: [secretA],
	});
	const database = (before.auth.options as BetterAuthOptions).database;
	const rotated = await getTestInstance(
		{ baseURL, database, plugins: plugins(), secrets: [secretB, secretA] },
		{ disableTestUser: true },
	);
	const { headers } = await before.signInWithTestUser();
	const client = await before.auth.api.adminCreateOAuthClient({
		headers,
		body: {
			redirect_uris: [redirectURI],
			token_endpoint_auth_method: "none",
			skip_consent: true,
		},
	});
	return { before, rotated, clientId: client.client_id };
}

/**
 * @see https://github.com/better-auth/better-auth/issues/12636
 */
describe("secret rotation for signed OAuth queries", () => {
	it("verifies a query signed with an earlier configured secret", async () => {
		const query = await signQuery("client-a", secretA.value);

		expect(await verifyOAuthQueryParams(query, rotatedConfig)).toBe(true);
		expect(await verifyOAuthQueryParams(query, secretB.value)).toBe(false);
	});

	it("rejects a query signed with a secret that is not configured", async () => {
		const query = await signQuery("client-a", unknownSecret.value);

		expect(await verifyOAuthQueryParams(query, rotatedConfig)).toBe(false);
	});

	it("still rejects a tampered or expired query under every configured secret", async () => {
		const query = new URLSearchParams(
			await signQuery("client-a", secretA.value),
		);
		query.set("state", "tampered");
		expect(await verifyOAuthQueryParams(query.toString(), rotatedConfig)).toBe(
			false,
		);

		const expired = new URLSearchParams(
			await signQuery("client-a", secretA.value),
		);
		expired.set("exp", String(Math.floor(Date.now() / 1000) - 10));
		expired.delete("sig");
		expired.set(
			"sig",
			await makeSignature(
				canonicalizeOAuthQueryParams(expired).toString(),
				secretA.value,
			),
		);
		expect(
			await verifyOAuthQueryParams(expired.toString(), rotatedConfig),
		).toBe(false);
	});

	it("lets the pre-login client lookup accept a query signed before the rotation", async () => {
		const { rotated, clientId } = await setup();
		const query = await signQuery(clientId, secretA.value);

		const result = await settle(
			rotated.auth.api.getOAuthClientPublicPrelogin({
				body: { client_id: clientId, oauth_query: query },
				asResponse: true,
			}),
		);

		expect(result.status).toBe(200);
		expect(result.body).toMatchObject({ client_id: clientId });
	});

	it("rejects a pre-login client lookup whose query no configured secret signed", async () => {
		const { rotated, clientId } = await setup();
		const query = await signQuery(clientId, unknownSecret.value);

		const result = await settle(
			rotated.auth.api.getOAuthClientPublicPrelogin({
				body: { client_id: clientId, oauth_query: query },
				asResponse: true,
			}),
		);

		expect(result.status).toBe(400);
		expect(result.body).toMatchObject({ error: "invalid_signature" });
	});

	it("accepts the signature of a sign-in query signed before the rotation", async () => {
		const { before, rotated, clientId } = await setup();
		const query = await signQuery(clientId, secretA.value);

		const result = await settle(
			rotated.auth.api.signInEmail({
				body: {
					email: before.testUser.email,
					password: before.testUser.password,
					oauth_query: query,
				} as never,
				asResponse: true,
			}),
		);
		// The signature check passes, so the flow reaches the lookup of the stored
		// authorization request, which this hand-signed query has no entry for.
		expect(result.body).toMatchObject({
			error: "invalid_request",
			error_description: "request not found",
		});
	});

	it("rejects a sign-in whose query no configured secret signed", async () => {
		const { before, rotated, clientId } = await setup();
		const query = await signQuery(clientId, unknownSecret.value);

		const result = await settle(
			rotated.auth.api.signInEmail({
				body: {
					email: before.testUser.email,
					password: before.testUser.password,
					oauth_query: query,
				} as never,
				asResponse: true,
			}),
		);

		expect(result.status).toBe(400);
		expect(result.body).toMatchObject({ error: "invalid_signature" });
	});
});
