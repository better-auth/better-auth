import type {
	BetterAuthOptions,
	DBAdapter,
	DBTransactionAdapter,
	User,
	Where,
} from "better-auth";
import { betterAuth } from "better-auth";
import type { MemoryDB } from "better-auth/adapters/memory";
import { memoryAdapter } from "better-auth/adapters/memory";
import { toNodeHandler } from "better-auth/node";
import { createHttpTestServer } from "better-auth/test";
import { describe, expect, it, vi } from "vitest";
import { scim } from ".";
import { normalizeSCIMUserEntraCompatibilityRequestBody } from "./active-normalization";
import type {
	SCIMBearerCredentialOptions,
	SCIMOptions,
	SCIMPatchOptions,
} from "./configuration";
import type { SCIMGroupMember, SCIMSubject, SCIMUser } from "./persistence";

const BASE_URL = "http://localhost:3000";
const SCIM_MEDIA_TYPE = "application/scim+json";
const SCIM_ERROR_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:Error";
const SCIM_USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
const SCIM_GROUP_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Group";
const SCIM_PATCH_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:PatchOp";

const RW_HEADERS = {
	authorization: "Bearer rw-token",
	"content-type": SCIM_MEDIA_TYPE,
};

interface SCIMTestData extends MemoryDB {
	user: User[];
	session: { id: string }[];
	verification: { id: string }[];
	account: { id: string }[];
	scimConnectionBinding: { id: string }[];
	scimIdentityTombstone: { id: string }[];
	scimSubject: SCIMSubject[];
	scimUser: SCIMUser[];
	scimGroup: { id: string; revision: number }[];
	scimGroupMember: SCIMGroupMember[];
	scimProjectionGrant: { id: string }[];
}

function createEmptyData(): SCIMTestData {
	return {
		user: [],
		session: [],
		verification: [],
		account: [],
		scimConnectionBinding: [],
		scimIdentityTombstone: [],
		scimSubject: [],
		scimUser: [],
		scimGroup: [],
		scimGroupMember: [],
		scimProjectionGrant: [],
	};
}

interface AdapterCounters {
	transactions: number;
	subjectIncrements: number;
	groupIncrements: number;
	reset(): void;
}

function createInstrumentedAdapter(data: SCIMTestData): {
	database: (options: BetterAuthOptions) => DBAdapter;
	counters: AdapterCounters;
} {
	const counters: AdapterCounters = {
		transactions: 0,
		subjectIncrements: 0,
		groupIncrements: 0,
		reset() {
			this.transactions = 0;
			this.subjectIncrements = 0;
			this.groupIncrements = 0;
		},
	};
	return {
		counters,
		database: (options: BetterAuthOptions): DBAdapter => {
			const adapter = memoryAdapter(data)(options);
			return {
				...adapter,
				transaction: async <Result>(
					callback: (trx: DBTransactionAdapter) => Promise<Result>,
				) => {
					counters.transactions++;
					return adapter.transaction(async (trx) => {
						const incrementOne: DBTransactionAdapter["incrementOne"] = async <
							Row,
						>(input: {
							model: string;
							where: Where[];
							increment: Record<string, number>;
							set?: Record<string, unknown>;
						}) => {
							if (input.model === "scimSubject") counters.subjectIncrements++;
							if (input.model === "scimGroup") counters.groupIncrements++;
							return trx.incrementOne<Row>(input);
						};
						return callback({ ...trx, incrementOne });
					});
				},
			};
		},
	};
}

function createAuth(
	overrides: {
		data?: SCIMTestData;
		database?: (options: BetterAuthOptions) => DBAdapter;
		connections?: SCIMOptions["connections"];
		authentication?: SCIMOptions["authentication"];
		patch?: SCIMPatchOptions;
	} = {},
) {
	const data = overrides.data ?? createEmptyData();
	const defaultCredentials: readonly SCIMBearerCredentialOptions[] = [
		{ type: "bearer", id: "rw-token", token: "rw-token" },
		{
			type: "bearer",
			id: "ro-token",
			token: "ro-token",
			scopes: ["scim.users.read", "scim.groups.read"],
		},
	];
	return {
		data,
		auth: betterAuth({
			baseURL: BASE_URL,
			database: overrides.database ?? memoryAdapter(data),
			plugins: [
				scim({
					connections: overrides.connections ?? [
						{ id: "workforce", credentials: defaultCredentials },
					],
					...(overrides.authentication
						? { authentication: overrides.authentication }
						: {}),
					...(overrides.patch ? { patch: overrides.patch } : {}),
				}),
			],
		}),
	};
}

async function expectSCIMError(
	response: Response,
	status: number,
	scimType?: string,
) {
	expect(response.status).toBe(status);
	expect(response.headers.get("content-type")).toBe(SCIM_MEDIA_TYPE);
	const body = (await response.json()) as {
		schemas: string[];
		status: string;
		scimType?: string;
		detail?: string;
	};
	expect(body).toMatchObject({
		schemas: [SCIM_ERROR_SCHEMA],
		status: status.toString(),
		...(scimType ? { scimType } : {}),
	});
	if (scimType === undefined) {
		expect(body.scimType).toBeUndefined();
	}
	return body;
}

function createTrackedBodyRequest(
	url: string,
	method: string,
	headers: Record<string, string>,
	chunks: string[],
) {
	const encoder = new TextEncoder();
	let chunksRead = 0;
	const stream = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				const next = chunks[chunksRead];
				if (next === undefined) {
					controller.close();
					return;
				}
				chunksRead++;
				controller.enqueue(encoder.encode(next));
			},
		},
		{ highWaterMark: 0 },
	);
	const request = new Request(url, {
		method,
		headers,
		body: stream,
		duplex: "half",
	} as RequestInit);
	return {
		request,
		getChunksRead: () => chunksRead,
	};
}

/**
 * @see https://datatracker.ietf.org/doc/html/rfc7644#section-3.5.2
 * @see https://datatracker.ietf.org/doc/html/rfc7644#section-3.12
 */
describe("SCIM PATCH bounds, early authentication, and linear processing", () => {
	it("validates SCIM patch limit options at plugin construction", () => {
		const connections = [
			{
				id: "workforce",
				credentials: [{ type: "bearer" as const, id: "t", token: "t" }],
			},
		];
		expect(() =>
			scim({ connections, patch: null as unknown as SCIMPatchOptions }),
		).toThrow("SCIM patch options must be an object.");

		for (const field of [
			"maxDocumentBytes",
			"maxOperations",
			"maxTargets",
			"maxPathLength",
		] as const) {
			for (const invalid of [
				0,
				-1,
				1.5,
				Number.NaN,
				Number.POSITIVE_INFINITY,
			]) {
				expect(() =>
					scim({ connections, patch: { [field]: invalid } }),
				).toThrow(`SCIM patch.${field} must be a positive integer.`);
			}
		}

		expect(() =>
			scim({
				connections,
				patch: {
					maxDocumentBytes: 4096,
					maxOperations: 20,
					maxTargets: 40,
					maxPathLength: 128,
				},
			}),
		).not.toThrow();
	});

	it("authenticates and authorizes before inspecting media type or reading body streams", async () => {
		const { auth } = createAuth({
			patch: { maxDocumentBytes: 64 },
		});
		const user = await auth.api.createSCIMUser({
			body: { schemas: [SCIM_USER_SCHEMA], userName: "ada@example.com" },
			headers: { authorization: "Bearer rw-token" },
		});
		const patchUrl = `${BASE_URL}/api/auth/scim/v2/Users/${encodeURIComponent(user.id)}`;

		// Unauthenticated request with wrong media type and invalid oversized body returns 401 without reading body.
		const unauth = createTrackedBodyRequest(
			patchUrl,
			"PATCH",
			{ "content-type": "text/plain" },
			["{not-json", "x".repeat(512)],
		);
		const unauthRes = await auth.handler(unauth.request);
		await expectSCIMError(unauthRes, 401);
		expect(unauthRes.headers.get("www-authenticate")).toBe(
			'Bearer realm="SCIM"',
		);
		expect(unauth.getChunksRead()).toBe(0);
		expect(unauth.request.bodyUsed).toBe(false);

		// Authenticated token missing write scope returns 403 without reading body.
		const forbidden = createTrackedBodyRequest(
			patchUrl,
			"PATCH",
			{
				authorization: "Bearer ro-token",
				"content-type": SCIM_MEDIA_TYPE,
			},
			["x".repeat(512)],
		);
		const forbiddenRes = await auth.handler(forbidden.request);
		await expectSCIMError(forbiddenRes, 403);
		expect(forbidden.getChunksRead()).toBe(0);
		expect(forbidden.request.bodyUsed).toBe(false);

		// Unknown SCIM path returns 404 without reading body.
		const missingRoute = createTrackedBodyRequest(
			`${BASE_URL}/api/auth/scim/v2/Unknown/123`,
			"PATCH",
			{
				authorization: "Bearer rw-token",
				"content-type": "text/plain",
			},
			["x".repeat(512)],
		);
		const missingRes = await auth.handler(missingRoute.request);
		expect(missingRes.status).toBe(404);
		expect(missingRoute.getChunksRead()).toBe(0);
		expect(missingRoute.request.bodyUsed).toBe(false);
	});

	it("invokes dynamic verifyBearerToken exactly once per SCIM PATCH request", async () => {
		const verifyBearerToken = vi.fn(async ({ token }: { token: string }) =>
			token === "dynamic-token"
				? {
						connectionId: "workforce",
						credentialId: "oauth-1",
						scopes: ["scim.users.write", "scim.users.read"] as const,
					}
				: null,
		);
		const { auth } = createAuth({
			connections: [{ id: "workforce", credentials: [] }],
			authentication: { verifyBearerToken },
		});
		const user = await auth.api.createSCIMUser({
			body: { schemas: [SCIM_USER_SCHEMA], userName: "once@example.com" },
			headers: { authorization: "Bearer dynamic-token" },
		});
		verifyBearerToken.mockClear();

		const response = await auth.handler(
			new Request(
				`${BASE_URL}/api/auth/scim/v2/Users/${encodeURIComponent(user.id)}`,
				{
					method: "PATCH",
					headers: {
						authorization: "Bearer dynamic-token",
						"content-type": SCIM_MEDIA_TYPE,
					},
					body: JSON.stringify({
						schemas: [SCIM_PATCH_SCHEMA],
						Operations: [
							{ op: "replace", path: "displayName", value: "Updated Name" },
						],
					}),
				},
			),
		);

		expect(response.status).toBe(200);
		expect(verifyBearerToken).toHaveBeenCalledTimes(1);
	});

	it.each(["declared", "chunked"])(
		"returns a SCIM 413 for an oversized %s body and serves the next request",
		async (transfer) => {
			const { auth } = createAuth({ patch: { maxDocumentBytes: 32 } });
			const server = await createHttpTestServer();
			try {
				server.setRequestHandler(toNodeHandler(auth.handler));
				const body =
					JSON.stringify({ schemas: [SCIM_PATCH_SCHEMA], Operations: [] }) +
					" ".repeat(1_048_576);
				const usersURL = `${server.url}/api/auth/scim/v2/Users`;
				const response = await fetch(`${usersURL}/example`, {
					method: "PATCH",
					headers: RW_HEADERS,
					body: transfer === "declared" ? body : new Blob([body]).stream(),
					duplex: "half",
				} as RequestInit);
				const error = await expectSCIMError(response, 413);
				expect(error.detail).toContain("32 bytes");
				expect(response.headers.get("connection")).toBe("keep-alive");
				// Fetch can alternate between two pooled connections.
				for (let i = 0; i < 2; i++) {
					const next = await fetch(usersURL, { headers: RW_HEADERS });
					expect(next.status).toBe(200);
					expect(await next.json()).toMatchObject({ totalResults: 0 });
				}
			} finally {
				server.server.closeAllConnections();
				await server.close();
			}
		},
	);

	it("enforces configurable maxDocumentBytes on declared Content-Length, chunked HTTP streams, and direct calls", async () => {
		const exactBody = JSON.stringify({
			schemas: [SCIM_PATCH_SCHEMA],
			Operations: [{ op: "replace", path: "title", value: "Eng" }],
		});
		const exactBytes = new TextEncoder().encode(exactBody).byteLength;
		const { auth } = createAuth({
			patch: { maxDocumentBytes: exactBytes },
		});
		const user = await auth.api.createSCIMUser({
			body: { schemas: [SCIM_USER_SCHEMA], userName: "bytes@example.com" },
			headers: { authorization: "Bearer rw-token" },
		});
		const patchUrl = `${BASE_URL}/api/auth/scim/v2/Users/${encodeURIComponent(user.id)}`;

		// Exact byte ceiling succeeds.
		const atLimit = await auth.handler(
			new Request(patchUrl, {
				method: "PATCH",
				headers: {
					authorization: "Bearer rw-token",
					"content-type": SCIM_MEDIA_TYPE,
				},
				body: exactBody,
			}),
		);
		expect(atLimit.status).toBe(200);

		// Oversized declared Content-Length rejects immediately with 413 without reading chunks.
		const declared = createTrackedBodyRequest(
			patchUrl,
			"PATCH",
			{
				authorization: "Bearer rw-token",
				"content-type": SCIM_MEDIA_TYPE,
				"content-length": String(exactBytes + 100),
			},
			[exactBody, " ".repeat(100)],
		);
		await expectSCIMError(await auth.handler(declared.request), 413);
		expect(declared.getChunksRead()).toBe(0);

		// Stop reading as soon as the chunked body exceeds maxDocumentBytes.
		const chunked = createTrackedBodyRequest(
			patchUrl,
			"PATCH",
			{
				authorization: "Bearer rw-token",
				"content-type": SCIM_MEDIA_TYPE,
			},
			["a".repeat(exactBytes), "b", "c".repeat(1024)],
		);
		await expectSCIMError(await auth.handler(chunked.request), 413);
		expect(chunked.getChunksRead()).toBe(2);

		// Direct auth.api.patchSCIMUser enforces maxDocumentBytes too.
		await expect(
			auth.api.patchSCIMUser({
				params: { userId: user.id },
				headers: { authorization: "Bearer rw-token" },
				body: {
					schemas: [SCIM_PATCH_SCHEMA],
					Operations: [
						{ op: "replace", path: "title", value: "Engineer Overflow" },
					],
				},
			}),
		).rejects.toMatchObject({ statusCode: 413 });

		// Direct auth.api calls supplying both explicit body and request preserve body and enforce limits.
		const forwardedRequest = new Request(patchUrl, {
			method: "PATCH",
			headers: {
				authorization: "Bearer rw-token",
				"content-type": "text/plain",
			},
			body: "already-consumed",
		});
		await forwardedRequest.text();
		const directWithRequest = await auth.api.patchSCIMUser({
			params: { userId: user.id },
			headers: { authorization: "Bearer rw-token" },
			request: forwardedRequest,
			asResponse: false,
			body: {
				schemas: [SCIM_PATCH_SCHEMA],
				Operations: [{ op: "replace", path: "title", value: "Eng" }],
			},
		});
		expect(directWithRequest.title).toBe("Eng");

		await expect(
			auth.api.patchSCIMUser({
				params: { userId: user.id },
				headers: { authorization: "Bearer rw-token" },
				request: forwardedRequest,
				asResponse: false,
				body: {
					schemas: [SCIM_PATCH_SCHEMA],
					Operations: [
						{ op: "replace", path: "title", value: "Engineer Overflow" },
					],
				},
			}),
		).rejects.toMatchObject({ statusCode: 413 });
	});

	it("enforces configurable maxOperations, maxTargets, maxPathLength, and nesting depth with RFC 7644 errors", async () => {
		const { auth } = createAuth({
			patch: {
				maxOperations: 3,
				maxTargets: 5,
				maxPathLength: 40,
			},
		});
		const headers = {
			authorization: "Bearer rw-token",
			"content-type": SCIM_MEDIA_TYPE,
		};
		const user = await auth.api.createSCIMUser({
			body: { schemas: [SCIM_USER_SCHEMA], userName: "limits@example.com" },
			headers: { authorization: "Bearer rw-token" },
		});
		const group = await auth.api.createSCIMGroup({
			body: { schemas: [SCIM_GROUP_SCHEMA], displayName: "Limits Group" },
			headers: { authorization: "Bearer rw-token" },
		});
		const userUrl = `${BASE_URL}/api/auth/scim/v2/Users/${encodeURIComponent(user.id)}`;
		const groupUrl = `${BASE_URL}/api/auth/scim/v2/Groups/${encodeURIComponent(group.id)}`;

		// Operations count > maxOperations -> 400 tooMany.
		const tooManyOps = await auth.handler(
			new Request(userUrl, {
				method: "PATCH",
				headers,
				body: JSON.stringify({
					schemas: [SCIM_PATCH_SCHEMA],
					Operations: [
						{ op: "replace", path: "title", value: "A" },
						{ op: "replace", path: "title", value: "B" },
						{ op: "replace", path: "title", value: "C" },
						{ op: "replace", path: "title", value: "D" },
					],
				}),
			}),
		);
		await expectSCIMError(tooManyOps, 400, "tooMany");

		// Aggregate targets across operations > maxTargets -> 400 tooMany.
		const tooManyGroupTargets = await auth.handler(
			new Request(groupUrl, {
				method: "PATCH",
				headers,
				body: JSON.stringify({
					schemas: [SCIM_PATCH_SCHEMA],
					Operations: [
						{
							op: "add",
							path: "members",
							value: [{ value: "u1" }, { value: "u2" }, { value: "u3" }],
						},
						{
							op: "add",
							path: "members",
							value: [{ value: "u4" }, { value: "u5" }, { value: "u6" }],
						},
					],
				}),
			}),
		);
		await expectSCIMError(tooManyGroupTargets, 400, "tooMany");

		// Pathless object attribute keys exceeding maxTargets -> 400 tooMany.
		const tooManyPathlessKeys = await auth.handler(
			new Request(userUrl, {
				method: "PATCH",
				headers,
				body: JSON.stringify({
					schemas: [SCIM_PATCH_SCHEMA],
					Operations: [
						{
							op: "replace",
							value: {
								title: "T",
								userType: "Employee",
								locale: "en-US",
								timezone: "UTC",
								preferredLanguage: "en",
								displayName: "Too Many Keys",
							},
						},
					],
				}),
			}),
		);
		await expectSCIMError(tooManyPathlessKeys, 400, "tooMany");

		// Operation path > maxPathLength -> 400 invalidPath.
		const longPath = await auth.handler(
			new Request(userUrl, {
				method: "PATCH",
				headers,
				body: JSON.stringify({
					schemas: [SCIM_PATCH_SCHEMA],
					Operations: [{ op: "replace", path: "a".repeat(41), value: "x" }],
				}),
			}),
		);
		await expectSCIMError(longPath, 400, "invalidPath");

		// Pathless key > maxPathLength -> 400 invalidPath.
		const longPathlessKey = await auth.handler(
			new Request(userUrl, {
				method: "PATCH",
				headers,
				body: JSON.stringify({
					schemas: [SCIM_PATCH_SCHEMA],
					Operations: [{ op: "replace", value: { ["k".repeat(41)]: "x" } }],
				}),
			}),
		);
		await expectSCIMError(longPathlessKey, 400, "invalidPath");

		// Value nesting depth > 32 -> 400 invalidValue (never 500 RangeError).
		let nested: unknown = "leaf";
		for (let i = 0; i < 34; i++) nested = { a: nested };
		const tooDeep = await auth.handler(
			new Request(userUrl, {
				method: "PATCH",
				headers,
				body: JSON.stringify({
					schemas: [SCIM_PATCH_SCHEMA],
					Operations: [{ op: "replace", path: "title", value: nested }],
				}),
			}),
		);
		await expectSCIMError(tooDeep, 400, "invalidValue");
	});

	it("handles linear path normalization and multi-valued User PATCH updates without quadratic backtracking or reordering", async () => {
		// Previously quadratic in MULTI_VALUED_PRIMARY_PATH_PATTERN with 50k spaces.
		const paddedPath = `emails${" ".repeat(50_000)}x`;
		const normalized = normalizeSCIMUserEntraCompatibilityRequestBody("PATCH", {
			schemas: [SCIM_PATCH_SCHEMA],
			Operations: [{ op: "replace", path: paddedPath, value: "True" }],
		});
		expect(normalized).toEqual({
			schemas: [SCIM_PATCH_SCHEMA],
			Operations: [{ op: "replace", path: paddedPath, value: "True" }],
		});

		// Quoted closing brackets inside filter values normalize cleanly.
		expect(
			normalizeSCIMUserEntraCompatibilityRequestBody("PATCH", {
				schemas: [SCIM_PATCH_SCHEMA],
				Operations: [
					{
						op: "replace",
						path: 'emails[type eq "a]b"].primary',
						value: "True",
					},
				],
			}),
		).toEqual({
			schemas: [SCIM_PATCH_SCHEMA],
			Operations: [
				{
					op: "replace",
					path: 'emails[type eq "a]b"].primary',
					value: true,
				},
			],
		});

		const { auth } = createAuth();
		const headers = {
			authorization: "Bearer rw-token",
			"content-type": SCIM_MEDIA_TYPE,
		};
		const user = await auth.api.createSCIMUser({
			body: {
				schemas: [SCIM_USER_SCHEMA],
				userName: "linear@example.com",
				phoneNumbers: [
					{ value: "+1-555-0100", type: "work", primary: true },
					{ value: "+1-555-0101", type: "mobile", primary: false },
				],
			},
			headers: { authorization: "Bearer rw-token" },
		});

		// Replace filtered entry in place and verify insertion order and primary demotion stay intact.
		const patchRes = await auth.handler(
			new Request(
				`${BASE_URL}/api/auth/scim/v2/Users/${encodeURIComponent(user.id)}`,
				{
					method: "PATCH",
					headers,
					body: JSON.stringify({
						schemas: [SCIM_PATCH_SCHEMA],
						Operations: [
							{
								op: "replace",
								path: 'phoneNumbers[type eq "work"].value',
								value: "+1-555-0200",
							},
							{
								op: "replace",
								path: 'phoneNumbers[type eq "mobile"].primary',
								value: "True",
							},
						],
					}),
				},
			),
		);
		expect(patchRes.status).toBe(200);
		expect(await patchRes.json()).toMatchObject({
			phoneNumbers: [
				{ value: "+1-555-0200", type: "work", primary: false },
				{ value: "+1-555-0101", type: "mobile", primary: true },
			],
		});

		// Multi-value primary selection preserves array order even after earlier entries were demoted.
		const orderedUser = await auth.api.createSCIMUser({
			body: {
				schemas: [SCIM_USER_SCHEMA],
				userName: "order-primary@example.com",
				phoneNumbers: [
					{ value: "+1-555-0111", type: "home", primary: true },
					{ value: "+1-555-0222", type: "work", primary: false },
					{ value: "+1-555-0333", type: "mobile", primary: false },
				],
			},
			headers: { authorization: "Bearer rw-token" },
		});
		const primaryOrderRes = await auth.handler(
			new Request(
				`${BASE_URL}/api/auth/scim/v2/Users/${encodeURIComponent(orderedUser.id)}`,
				{
					method: "PATCH",
					headers,
					body: JSON.stringify({
						schemas: [SCIM_PATCH_SCHEMA],
						Operations: [
							{
								op: "add",
								path: "phoneNumbers",
								value: [{ value: "+1-555-0444", type: "other", primary: true }],
							},
							{
								op: "replace",
								path: "phoneNumbers[primary eq false].primary",
								value: true,
							},
						],
					}),
				},
			),
		);
		expect(primaryOrderRes.status).toBe(200);
		expect(await primaryOrderRes.json()).toMatchObject({
			phoneNumbers: [
				{ value: "+1-555-0111", type: "home", primary: true },
				{ value: "+1-555-0222", type: "work", primary: false },
				{ value: "+1-555-0333", type: "mobile", primary: false },
				{ value: "+1-555-0444", type: "other", primary: false },
			],
		});
	});

	it("supports a 1,000-member Group swap under default PATCH limits", async () => {
		const data = createEmptyData();
		const { auth } = createAuth({ data });
		const now = new Date();
		const oldIds: string[] = [];
		const newIds: string[] = [];
		for (let i = 0; i < 1_000; i++) {
			const oldId = `old-scim-user-${i}`;
			const newId = `new-scim-user-${i}`;
			oldIds.push(oldId);
			newIds.push(newId);
			for (const [id, idx] of [
				[oldId, i],
				[newId, i + 1_000],
			] as const) {
				const userId = `ba-user-${idx}`;
				data.user.push({
					id: userId,
					email: `user-${idx}@example.com`,
					name: `User ${idx}`,
					emailVerified: false,
					createdAt: now,
					updatedAt: now,
				});
				data.scimSubject.push({
					id: `subj-${idx}`,
					userId,
					profileSourceId: id,
					revision: 0,
					createdAt: now,
					updatedAt: now,
				});
				data.scimUser.push({
					id,
					connectionId: "workforce",
					provisioningDomainId: "workforce",
					userId,
					connectionUserKey: `workforce:${userId}`,
					userName: `user-${idx}@example.com`,
					userNameKey: `workforce:user-${idx}@example.com`,
					primaryEmail: `user-${idx}@example.com`,
					workEmailValueIndex: `|user-${idx}@example.com|`,
					emailValueIndex: `|user-${idx}@example.com|`,
					displayName: `User ${idx}`,
					formattedName: `User ${idx}`,
					givenName: null,
					familyName: null,
					serializedEmails: JSON.stringify([
						{ value: `user-${idx}@example.com`, primary: true },
					]),
					serializedAttributes: null,
					externalId: null,
					externalIdKey: null,
					active: true,
					orderKey: `order-${idx}`,
					createdAt: now,
					updatedAt: now,
				});
			}
		}

		const headers = { authorization: "Bearer rw-token" };
		const group = await auth.api.createSCIMGroup({
			body: {
				schemas: [SCIM_GROUP_SCHEMA],
				displayName: "Large Sync Group",
				members: oldIds.map((value) => ({ value })),
			},
			headers,
		});

		const response = await auth.handler(
			new Request(
				`${BASE_URL}/api/auth/scim/v2/Groups/${encodeURIComponent(group.id)}`,
				{
					method: "PATCH",
					headers: { ...headers, "content-type": SCIM_MEDIA_TYPE },
					body: JSON.stringify({
						schemas: [SCIM_PATCH_SCHEMA],
						Operations: [
							{
								op: "remove",
								path: "members",
								value: oldIds.map((value) => ({ value })),
							},
							{
								op: "add",
								path: "members",
								value: newIds.map((value) => ({ value })),
							},
						],
					}),
				},
			),
		);
		expect(response.status).toBe(200);
		const patched = (await response.json()) as { members: { value: string }[] };
		expect(patched.members).toHaveLength(1_000);
		expect(patched.members[0]?.value).toBe("new-scim-user-0");
	});

	it("validates User and Group PATCH deltas and ownership before acquiring locks or opening write transactions", async () => {
		const data = createEmptyData();
		const { database, counters } = createInstrumentedAdapter(data);
		const { auth } = createAuth({
			data,
			database,
			connections: [
				{
					id: "conn-a",
					provisioningDomainId: "shared-domain",
					credentials: [{ type: "bearer", id: "tok-a", token: "tok-a" }],
				},
				{
					id: "conn-b",
					provisioningDomainId: "shared-domain",
					credentials: [{ type: "bearer", id: "tok-b", token: "tok-b" }],
				},
			],
		});
		const headersA = { authorization: "Bearer tok-a" };
		const headersB = { authorization: "Bearer tok-b" };

		const userA = await auth.api.createSCIMUser({
			body: { schemas: [SCIM_USER_SCHEMA], userName: "a@example.com" },
			headers: headersA,
		});
		const userA2 = await auth.api.createSCIMUser({
			body: { schemas: [SCIM_USER_SCHEMA], userName: "a2@example.com" },
			headers: headersA,
		});
		const userB = await auth.api.createSCIMUser({
			body: { schemas: [SCIM_USER_SCHEMA], userName: "b@example.com" },
			headers: headersB,
		});
		const groupA = await auth.api.createSCIMGroup({
			body: {
				schemas: [SCIM_GROUP_SCHEMA],
				displayName: "Group A",
				members: [{ value: userA.id }],
			},
			headers: headersA,
		});
		const userBInternalId = data.scimUser.find(
			(u) => u.id === userB.id,
		)?.userId;
		const readSubjectBRevision = () => {
			const row = data.scimSubject.find((s) => s.userId === userBInternalId);
			if (!row) throw new Error("Expected subject for Connection B user");
			return row.revision;
		};
		const subjectBRevisionBefore = readSubjectBRevision();

		// 1. Invalid User PATCH path opens 0 transactions and takes 0 subject locks.
		counters.reset();
		await expect(
			auth.api.patchSCIMUser({
				params: { userId: userA.id },
				headers: headersA,
				body: {
					schemas: [SCIM_PATCH_SCHEMA],
					Operations: [{ op: "replace", path: "unknownAttr", value: "x" }],
				},
			}),
		).rejects.toMatchObject({
			body: expect.objectContaining({ scimType: "invalidPath" }),
		});
		expect(counters.transactions).toBe(0);
		expect(counters.subjectIncrements).toBe(0);

		// 2. Duplicate userName on User PATCH opens 0 transactions and takes 0 subject locks.
		counters.reset();
		await expect(
			auth.api.patchSCIMUser({
				params: { userId: userA.id },
				headers: headersA,
				body: {
					schemas: [SCIM_PATCH_SCHEMA],
					Operations: [
						{ op: "replace", path: "userName", value: userA2.userName },
					],
				},
			}),
		).rejects.toMatchObject({
			body: expect.objectContaining({ scimType: "uniqueness" }),
		});
		expect(counters.transactions).toBe(0);
		expect(counters.subjectIncrements).toBe(0);

		// 3. No-op User PATCH (empty Operations or removing a missing multi-valued entry) takes 0 subject locks and keeps updatedAt unchanged.
		const persistedUserBeforeNoop = data.scimUser.find(
			(u) => u.id === userA.id,
		);
		if (!persistedUserBeforeNoop) throw new Error("Expected userA");
		const updatedAtBeforeNoop = persistedUserBeforeNoop.updatedAt;
		counters.reset();
		await auth.api.patchSCIMUser({
			params: { userId: userA.id },
			headers: headersA,
			body: {
				schemas: [SCIM_PATCH_SCHEMA],
				Operations: [],
			},
		});
		const missingAttrNoop = await auth.api.patchSCIMUser({
			params: { userId: userA.id },
			headers: headersA,
			body: {
				schemas: [SCIM_PATCH_SCHEMA],
				Operations: [{ op: "remove", path: 'phoneNumbers[type eq "home"]' }],
			},
		});
		expect(counters.subjectIncrements).toBe(0);
		expect(missingAttrNoop).not.toHaveProperty("phoneNumbers");
		expect(data.scimUser.find((u) => u.id === userA.id)?.updatedAt).toEqual(
			updatedAtBeforeNoop,
		);

		// 4. Group PATCH adding Connection B's user (same provisioningDomainId) fails with 0 transactions and 0 subject locks.
		counters.reset();
		await expect(
			auth.api.patchSCIMGroup({
				params: { groupId: groupA.id },
				headers: headersA,
				body: {
					schemas: [SCIM_PATCH_SCHEMA],
					Operations: [
						{ op: "add", path: "members", value: [{ value: userB.id }] },
					],
				},
			}),
		).rejects.toMatchObject({
			body: expect.objectContaining({ scimType: "invalidValue" }),
		});
		expect(counters.transactions).toBe(0);
		expect(counters.groupIncrements).toBe(0);
		expect(counters.subjectIncrements).toBe(0);
		expect(readSubjectBRevision()).toBe(subjectBRevisionBefore);

		// 5. Group PATCH removing an unowned Connection B user (same provisioningDomainId) never bumps Connection B's subject or Group revision.
		counters.reset();
		await auth.api.patchSCIMGroup({
			params: { groupId: groupA.id },
			headers: headersA,
			body: {
				schemas: [SCIM_PATCH_SCHEMA],
				Operations: [{ op: "remove", path: `members[value eq "${userB.id}"]` }],
			},
		});
		expect(counters.groupIncrements).toBe(0);
		expect(counters.subjectIncrements).toBe(0);
		expect(readSubjectBRevision()).toBe(subjectBRevisionBefore);

		// 6. Group POST and PUT with an unowned user fail with 0 transactions and 0 subject locks.
		counters.reset();
		await expect(
			auth.api.createSCIMGroup({
				headers: headersA,
				body: {
					schemas: [SCIM_GROUP_SCHEMA],
					displayName: "Foreign Create",
					members: [{ value: userB.id }],
				},
			}),
		).rejects.toMatchObject({
			body: expect.objectContaining({ scimType: "invalidValue" }),
		});
		expect(counters.transactions).toBe(0);
		expect(counters.subjectIncrements).toBe(0);

		counters.reset();
		await expect(
			auth.api.replaceSCIMGroup({
				params: { groupId: groupA.id },
				headers: headersA,
				body: {
					schemas: [SCIM_GROUP_SCHEMA],
					displayName: "Group A",
					members: [{ value: userB.id }],
				},
			}),
		).rejects.toMatchObject({
			body: expect.objectContaining({ scimType: "invalidValue" }),
		});
		expect(counters.transactions).toBe(0);
		expect(counters.subjectIncrements).toBe(0);
		expect(readSubjectBRevision()).toBe(subjectBRevisionBefore);
	});

	it("returns invalidValue when a target Group member is deleted before subject locks are acquired", async () => {
		const data = createEmptyData();
		let deleteBeforeSubjectLockUserId: string | undefined;
		const raceDatabase = (options: BetterAuthOptions): DBAdapter => {
			const adapter = memoryAdapter(data)(options);
			return {
				...adapter,
				transaction: async <Result>(
					callback: (trx: DBTransactionAdapter) => Promise<Result>,
				) =>
					adapter.transaction(async (trx) => {
						let inTrxUserLookups = 0;
						const findMany: DBTransactionAdapter["findMany"] = async <Row>(
							input: Parameters<DBTransactionAdapter["findMany"]>[0],
						) => {
							if (input.model === "scimUser" && deleteBeforeSubjectLockUserId) {
								inTrxUserLookups++;
								// Simulate a concurrent READ COMMITTED deletion right after the pre-lock ownership check (lookup #1) and before subject lock acquisition (lookup #2).
								if (inTrxUserLookups === 2) {
									const targetId = deleteBeforeSubjectLockUserId;
									deleteBeforeSubjectLockUserId = undefined;
									await trx.delete({
										model: "scimUser",
										where: [{ field: "id", value: targetId }],
									});
								}
							}
							return trx.findMany<Row>(input);
						};
						return callback({ ...trx, findMany });
					}),
			};
		};
		const { auth } = createAuth({ data, database: raceDatabase });
		const headers = { authorization: "Bearer rw-token" };
		const doomedUser = await auth.api.createSCIMUser({
			body: { schemas: [SCIM_USER_SCHEMA], userName: "doomed@example.com" },
			headers,
		});
		const group = await auth.api.createSCIMGroup({
			body: { schemas: [SCIM_GROUP_SCHEMA], displayName: "Race Group" },
			headers,
		});

		deleteBeforeSubjectLockUserId = doomedUser.id;
		await expect(
			auth.api.patchSCIMGroup({
				params: { groupId: group.id },
				headers,
				body: {
					schemas: [SCIM_PATCH_SCHEMA],
					Operations: [
						{ op: "add", path: "members", value: [{ value: doomedUser.id }] },
					],
				},
			}),
		).rejects.toMatchObject({
			statusCode: 400,
			body: expect.objectContaining({ scimType: "invalidValue" }),
		});
		expect(
			data.scimGroupMember.some((m) => m.scimUserId === doomedUser.id),
		).toBe(false);
	});
});
