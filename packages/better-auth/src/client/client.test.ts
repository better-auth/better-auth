// @vitest-environment happy-dom

import { isProxy } from "node:util/types";
import { BetterFetchError } from "@better-fetch/fetch";
import type { ReadableAtom } from "nanostores";
import { STORE_UNMOUNT_DELAY } from "nanostores";
import type { Accessor } from "solid-js";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import type { Ref } from "vue";
import type { Session, SessionQueryParams } from "../types";
import { createAuthClient as createLynxClient } from "./lynx";
import {
	adminClient,
	deviceAuthorizationClient,
	emailOTPClient,
	magicLinkClient,
	multiSessionClient,
	organizationClient,
	twoFactorClient,
} from "./plugins";
import type { ReactAuthClient } from "./react";
import { createAuthClient as createReactClient } from "./react";
import { createAuthClient as createSolidClient } from "./solid";
import { createAuthClient as createSvelteClient } from "./svelte";
import {
	testClientPlugin,
	testClientPlugin2,
	testDeepMergePluginA,
	testDeepMergePluginB,
} from "./test-plugin";
import { createAuthClient as createVanillaClient } from "./vanilla";
import { createAuthClient as createVueClient } from "./vue";

vi.mock("@lynx-js/react", () => ({
	useCallback: vi.fn(),
	useRef: vi.fn(),
	useSyncExternalStore: vi.fn(),
}));

describe("run time proxy", async () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("atom in proxy should not be proxy", async () => {
		const client = createVanillaClient();
		const atom = client.$store.atoms.session;
		expect(isProxy(atom)).toBe(false);
	});

	it("every framework client should expose the real $fetch and $store", async () => {
		// A key missing from the proxy routes silently falls through to the
		// dynamic path handler, so `client.$fetch(...)` would issue a request
		// to a phantom `/fetch` action instead of using the better-fetch
		// instance, and `$store.atoms.session` would resolve to a path proxy
		// instead of the session atom.
		const clients = {
			vanilla: createVanillaClient(),
			react: createReactClient(),
			solid: createSolidClient(),
			svelte: createSvelteClient(),
			vue: createVueClient(),
			lynx: createLynxClient(),
		};
		for (const [framework, client] of Object.entries(clients)) {
			expect(isProxy(client.$fetch), `${framework} $fetch`).toBe(false);
			expect(
				isProxy(client.$store.atoms.session),
				`${framework} session atom`,
			).toBe(false);
		}
	});

	it("proxy api should be called", async () => {
		let apiCalled = false;
		const client = createSolidClient({
			plugins: [testClientPlugin()],
			fetchOptions: {
				customFetchImpl: async (url, init) => {
					apiCalled = true;
					return new Response();
				},
				baseURL: "http://localhost:3000",
			},
		});
		await client.test();
		expect(apiCalled).toBe(true);
	});

	it("state listener should be called on matched path", async () => {
		const client = createSolidClient({
			plugins: [testClientPlugin()],
			fetchOptions: {
				customFetchImpl: async (url, init) => {
					return new Response();
				},
				baseURL: "http://localhost:3000",
			},
		});
		const res = client.useComputedAtom();
		expect(res()).toBe(0);
		await client.test();
		vi.useFakeTimers();
		setTimeout(() => {
			expect(res()).toBe(1);
		}, 100);
	});

	it("should call useSession", async () => {
		vi.useFakeTimers();
		let returnNull = false;
		const client = createSolidClient({
			plugins: [testClientPlugin()],
			fetchOptions: {
				customFetchImpl: async () => {
					if (returnNull) {
						return new Response(JSON.stringify(null));
					}
					return new Response(
						JSON.stringify({
							user: {
								id: 1,
								email: "test@email.com",
							},
						}),
					);
				},
				baseURL: "http://localhost:3000",
			},
		});
		const res = client.useSession();
		await vi.runAllTimersAsync();
		expect(res()).toMatchObject({
			data: { user: { id: 1, email: "test@email.com" } },
			error: null,
			isPending: false,
		});
		/**
		 * recall
		 */
		returnNull = true;
		await client.test2.signOut();
		await vi.runAllTimersAsync();
		expect(res()).toMatchObject({
			data: null,
			error: null,
			isPending: false,
		});
		vi.useRealTimers();
	});

	it("should hydrate session on an existing client", async () => {
		vi.useFakeTimers();
		const client = createSolidClient({
			fetchOptions: {
				customFetchImpl: async () =>
					new Response(
						JSON.stringify({
							user: {
								id: "2",
								email: "fresh@email.com",
							},
							session: {
								id: "session-2",
							},
						}),
					),
				baseURL: "http://localhost:3000",
			},
		});

		client.hydrateSession({
			user: {
				id: "1",
				name: "Hydrated User",
				email: "hydrated@email.com",
				emailVerified: false,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
			session: {
				id: "session-1",
				userId: "1",
				expiresAt: new Date(),
				token: "session-token-1",
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});

		const session = client.useSession();

		expect(session()).toMatchObject({
			data: {
				user: {
					id: "1",
					email: "hydrated@email.com",
				},
				session: {
					id: "session-1",
				},
			},
			error: null,
			isPending: false,
			isRefetching: false,
		});

		await vi.runAllTimersAsync();

		expect(session()).toMatchObject({
			data: {
				user: {
					id: "2",
					email: "fresh@email.com",
				},
				session: {
					id: "session-2",
				},
			},
			error: null,
			isPending: false,
			isRefetching: false,
		});
	});

	it("should not overwrite session when already hydrated", async () => {
		const client = createSolidClient({
			fetchOptions: {
				customFetchImpl: async () =>
					new Response(
						JSON.stringify({
							user: { id: "1", email: "fresh@email.com" },
							session: { id: "session-1" },
						}),
					),
				baseURL: "http://localhost:3000",
			},
		});

		client.hydrateSession({
			user: {
				id: "1",
				name: "First",
				email: "first@email.com",
				emailVerified: false,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
			session: {
				id: "session-1",
				userId: "1",
				expiresAt: new Date(),
				token: "token-1",
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});

		// Second call should be a no-op
		client.hydrateSession({
			user: {
				id: "2",
				name: "Second",
				email: "second@email.com",
				emailVerified: false,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
			session: {
				id: "session-2",
				userId: "2",
				expiresAt: new Date(),
				token: "token-2",
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});

		const session = client.useSession();
		expect(session().data?.user?.email).toBe("first@email.com");
	});

	it("should not hydrate when session is null", () => {
		const client = createSolidClient({
			fetchOptions: {
				customFetchImpl: async () => new Response(JSON.stringify(null)),
				baseURL: "http://localhost:3000",
			},
		});

		client.hydrateSession(null);

		const session = client.useSession();
		expect(session().data).toBeNull();
		expect(session().isPending).toBe(true);
	});

	/**
	 * Re-running hydrateSession on a later render (e.g. after sign-out cleared
	 * the atom) must not restore the stale initial session. Hydration is
	 * one-shot per client instance.
	 */
	it("should not re-hydrate after the session atom has been cleared", () => {
		const client = createVanillaClient({
			fetchOptions: {
				customFetchImpl: async () => new Response(JSON.stringify(null)),
				baseURL: "http://localhost:3000",
			},
		});

		const initialSession = {
			user: {
				id: "1",
				name: "Hydrated",
				email: "hydrated@email.com",
				emailVerified: false,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
			session: {
				id: "session-1",
				userId: "1",
				expiresAt: new Date(),
				token: "token-1",
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		};

		client.hydrateSession(initialSession);

		// Simulate sign-out clearing the session atom.
		const sessionAtom = client.$store.atoms.session!;
		sessionAtom.set({
			...sessionAtom.get(),
			data: null,
			isPending: false,
		});

		// A later render calls hydrateSession again with the same initialSession.
		client.hydrateSession(initialSession);

		expect(sessionAtom.get().data).toBeNull();
	});

	/**
	 * The auth client is a module-level singleton, so the session atom is shared
	 * across concurrent SSR requests. Writing during server render would leak one
	 * request's session into another. Hydration must be a no-op on the server.
	 */
	it("should not write to the shared atom during server render", () => {
		const client = createVanillaClient({
			fetchOptions: {
				customFetchImpl: async () => new Response(JSON.stringify(null)),
				baseURL: "http://localhost:3000",
			},
		});

		vi.stubGlobal("window", undefined);
		try {
			client.hydrateSession({
				user: {
					id: "user-a",
					name: "User A",
					email: "a@email.com",
					emailVerified: false,
					createdAt: new Date(),
					updatedAt: new Date(),
				},
				session: {
					id: "session-a",
					userId: "user-a",
					expiresAt: new Date(),
					token: "token-a",
					createdAt: new Date(),
					updatedAt: new Date(),
				},
			});
		} finally {
			vi.unstubAllGlobals();
		}

		expect(client.$store.atoms.session!.get().data).toBeNull();
	});

	it("should allow second argument fetch options", async () => {
		let called = false;
		const client = createSolidClient({
			plugins: [testClientPlugin()],
			fetchOptions: {
				customFetchImpl: async (url, init) => {
					return new Response();
				},
				baseURL: "http://localhost:3000",
			},
		});
		await client.test(
			{},
			{
				onSuccess(context) {
					called = true;
				},
			},
		);
		expect(called).toBe(true);
	});

	it("should not expose a 'then', 'catch', 'finally' property on the proxy", async () => {
		const client = createSolidClient({
			plugins: [testClientPlugin()],
			fetchOptions: {
				customFetchImpl: async () => new Response(),
				baseURL: "http://localhost:3000",
			},
		});
		const proxy = (client as any).test;
		expect(proxy.then).toBeUndefined();
		expect(proxy.catch).toBeUndefined();
		expect(proxy.finally).toBeUndefined();
	});
});

describe("type", () => {
	/**
	 * @see https://github.com/better-auth/better-auth/issues/10897
	 */
	it("keeps a client with more plugins assignable to a client type with fewer plugins", () => {
		type EmailOtpClient = ReactAuthClient<{
			plugins: [ReturnType<typeof emailOTPClient>];
		}>;
		const client = createReactClient({
			plugins: [emailOTPClient(), adminClient()],
		});
		expectTypeOf(client).toMatchTypeOf<EmailOtpClient>();
	});

	it("should not infer non-action endpoints", () => {
		const client = createReactClient({
			plugins: [testClientPlugin()],
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl: async (url, init) => {
					return new Response();
				},
			},
		});
		expectTypeOf<typeof client>().not.toHaveProperty("testNonAction");
		expectTypeOf<typeof client>().not.toHaveProperty("testServerScoped");
		expectTypeOf<typeof client>().not.toHaveProperty("testHttpScoped");
	});
	it("should infer session additional fields", () => {
		const client = createReactClient({
			plugins: [testClientPlugin()],
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl: async (url, init) => {
					return new Response();
				},
			},
		});
		type ReturnedSession = ReturnType<typeof client.useSession>;
		expectTypeOf<ReturnedSession>().toMatchTypeOf<{
			data: {
				user: {
					id: string;
					email: string;
					emailVerified: boolean;
					name: string;
					createdAt: Date;
					updatedAt: Date;
					image?: string | undefined | null;
					testField4: string;
					testField?: string | undefined | null;
					testField2?: number | undefined | null;
				};
				session: Session;
			} | null;
			error: BetterFetchError | null;
			isPending: boolean;
		}>();
	});
	it("should infer hydrateSession react", () => {
		const client = createReactClient({
			plugins: [testClientPlugin()],
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl: async () => {
					return new Response();
				},
			},
		});
		type HydrateSession = typeof client.hydrateSession;
		expectTypeOf<HydrateSession>().toMatchTypeOf<
			(session: ReturnType<typeof client.useSession>["data"]) => void
		>();
	});
	it("should keep optional user and session fields optional in auth responses", async () => {
		const client = createReactClient({
			plugins: [testClientPlugin()],
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl: async () => Response.json({ redirect: false }),
			},
		});
		const { data } = await client.testOptionalAuthFields();
		type Data = NonNullable<typeof data>;

		expect(data).toEqual({ redirect: false });
		expectTypeOf<{ redirect: boolean }>().toExtend<Data>();
		expectTypeOf<Data["user"]>().toEqualTypeOf<
			typeof client.$Infer.Session.user | undefined
		>();
		expectTypeOf<Data["session"]>().toEqualTypeOf<
			typeof client.$Infer.Session.session | null | undefined
		>();
	});
	it("should infer resolved hooks react", () => {
		const client = createReactClient({
			plugins: [testClientPlugin()],
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl: async (url, init) => {
					return new Response();
				},
			},
		});
		expectTypeOf(client.useComputedAtom).toEqualTypeOf<() => number>();
	});
	it("should infer resolved hooks solid", () => {
		const client = createSolidClient({
			plugins: [testClientPlugin()],
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl: async (url, init) => {
					return new Response();
				},
			},
		});
		expectTypeOf(client.useComputedAtom).toEqualTypeOf<
			() => Accessor<number>
		>();
	});
	it("should infer resolved hooks vue", () => {
		const client = createVueClient({
			plugins: [testClientPlugin()],
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl: async (url, init) => {
					return new Response();
				},
			},
		});
		expectTypeOf(client.useComputedAtom).toEqualTypeOf<
			() => Readonly<Ref<number>>
		>();
	});
	it("should infer resolved hooks svelte", () => {
		const client = createSvelteClient({
			plugins: [testClientPlugin()],
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl: async (url, init) => {
					return new Response();
				},
			},
		});
		expectTypeOf(client.useComputedAtom).toEqualTypeOf<
			() => ReadableAtom<number>
		>();
	});

	it("should infer actions", () => {
		const client = createSolidClient({
			plugins: [testClientPlugin(), testClientPlugin2()],
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl: async (url, init) => {
					return new Response();
				},
			},
		});
		expectTypeOf(client.setTestAtom).toEqualTypeOf<(value: boolean) => void>();
		expectTypeOf(client.test.signOut).toEqualTypeOf<() => Promise<void>>();
	});

	it("should infer magic link metadata in sign-in request", () => {
		const client = createReactClient({
			plugins: [magicLinkClient()],
		});

		type SignInMagicLinkInput = NonNullable<
			Parameters<typeof client.signIn.magicLink>[0]
		>;

		expectTypeOf<SignInMagicLinkInput>().toMatchTypeOf<{
			email: string;
			name?: string | undefined;
			callbackURL?: string | undefined;
			newUserCallbackURL?: string | undefined;
			errorCallbackURL?: string | undefined;
			metadata?: Record<string, any> | undefined;
		}>();

		const request: SignInMagicLinkInput = {
			email: "test@email.com",
			metadata: {
				inviteId: "123",
			},
		};

		expectTypeOf(request.metadata).toEqualTypeOf<
			Record<string, any> | undefined
		>();
	});

	it("should infer session", () => {
		const client = createSolidClient({
			plugins: [testClientPlugin(), testClientPlugin2(), twoFactorClient()],
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl: async (url, init) => {
					return new Response();
				},
			},
		});
		const $infer = client.$Infer;
		expectTypeOf<typeof $infer.Session>().toEqualTypeOf<{
			session: {
				id: string;
				userId: string;
				expiresAt: Date;
				token: string;
				ipAddress?: string | undefined | null;
				userAgent?: string | undefined | null;
				createdAt: Date;
				updatedAt: Date;
			};
			user: {
				id: string;
				email: string;
				emailVerified: boolean;
				name: string;
				createdAt: Date;
				updatedAt: Date;
				image?: string | undefined | null;
				testField4: string;
				testField?: string | undefined | null;
				testField2?: number | undefined | null;
				twoFactorEnabled: boolean | undefined | null;
			};
		}>();
	});

	it("should infer session react", () => {
		const client = createReactClient({
			plugins: [organizationClient(), twoFactorClient(), emailOTPClient()],
		});
		const $infer = client.$Infer.Session;
		expectTypeOf<typeof $infer.user>().toEqualTypeOf<{
			name: string;
			id: string;
			email: string;
			emailVerified: boolean;
			createdAt: Date;
			updatedAt: Date;
			image?: string | undefined | null;
			twoFactorEnabled: boolean | undefined | null;
		}>();
	});

	it("should infer `throw:true` in fetch options", async () => {
		const client = createReactClient({
			plugins: [testClientPlugin()],
			baseURL: "http://localhost:3000",
			fetchOptions: {
				throw: true,
				customFetchImpl: async (url, init) => {
					return new Response();
				},
			},
		});
		const data = client.getSession();
		expectTypeOf(data).toMatchTypeOf<
			Promise<{
				user: {
					id: string;
					email: string;
					emailVerified: boolean;
					name: string;
					createdAt: Date;
					updatedAt: Date;
					image?: string | undefined | null;
					testField4: string;
					testField?: string | undefined | null;
					testField2?: number | undefined | null;
				};
				session: {
					id: string;
					userId: string;
					expiresAt: Date;
					ipAddress?: string | undefined | null;
					userAgent?: string | undefined | null;
				};
			} | null>
		>();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9781
	 */
	describe("useSession().data with nullable types", () => {
		it("useSession().data should be nullable with `throw:true` - react", () => {
			const client = createReactClient({
				plugins: [testClientPlugin()],
				baseURL: "http://localhost:3000",
				fetchOptions: {
					throw: true,
					customFetchImpl: async (url, init) => {
						return new Response();
					},
				},
			});

			type UseSessionReturn = ReturnType<typeof client.useSession>;
			type DataField = UseSessionReturn["data"];
			expectTypeOf<null>().toMatchTypeOf<DataField>();
		});

		it("useSession().data should be nullable with `throw:true` - vue", () => {
			const client = createVueClient({
				plugins: [testClientPlugin()],
				baseURL: "http://localhost:3000",
				fetchOptions: {
					throw: true,
					customFetchImpl: async (url, init) => {
						return new Response();
					},
				},
			});

			const session = client.useSession();
			type DataField = (typeof session)["value"]["data"];
			expectTypeOf<null>().toMatchTypeOf<DataField>();
		});

		it("useSession().data should be nullable with `throw:true` - solid", () => {
			const client = createSolidClient({
				plugins: [testClientPlugin()],
				baseURL: "http://localhost:3000",
				fetchOptions: {
					throw: true,
					customFetchImpl: async (url, init) => {
						return new Response();
					},
				},
			});

			type UseSession = ReturnType<typeof client.useSession>;
			type UseSessionReturn = ReturnType<UseSession>;
			type DataField = UseSessionReturn["data"];
			expectTypeOf<null>().toMatchTypeOf<DataField>();
		});

		it("useSession().data should be nullable with `throw:true` - svelte", () => {
			const client = createSvelteClient({
				plugins: [testClientPlugin()],
				baseURL: "http://localhost:3000",
				fetchOptions: {
					throw: true,
					customFetchImpl: async (url, init) => {
						return new Response();
					},
				},
			});

			type UseSessionAtom = ReturnType<typeof client.useSession>;
			type UseSessionReturn = ReturnType<UseSessionAtom["get"]>;
			type DataField = UseSessionReturn["data"];
			expectTypeOf<null>().toMatchTypeOf<DataField>();
		});

		it("useSession().data should be nullable with `throw:true` - vanilla", () => {
			const client = createVanillaClient({
				plugins: [testClientPlugin()],
				baseURL: "http://localhost:3000",
				fetchOptions: {
					throw: true,
					customFetchImpl: async (url, init) => {
						return new Response();
					},
				},
			});

			type UseSessionAtom = typeof client.useSession;
			type UseSessionReturn = ReturnType<UseSessionAtom["get"]>;
			type DataField = UseSessionReturn["data"];
			expectTypeOf<null>().toMatchTypeOf<DataField>();
		});
	});

	it("should infer `error` schema correctly", async () => {
		const client = createSolidClient({
			plugins: [testClientPlugin()],
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl: async (url, init) => {
					return new Response();
				},
			},
		});
		const { error } = await client.test();
		expectTypeOf(error!).toMatchObjectType<{
			code: number;
			message: string;
			test: boolean;
		}>();
	});

	it("should support refetch with query parameters", () => {
		const client = createReactClient({
			plugins: [testClientPlugin()],
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl: async (url, init) => {
					return new Response();
				},
			},
		});

		type UseSessionReturn = ReturnType<typeof client.useSession>;
		expectTypeOf<UseSessionReturn>().toMatchTypeOf<{
			data: {
				user: {
					id: string;
					email: string;
					emailVerified: boolean;
					name: string;
					createdAt: Date;
					updatedAt: Date;
					image?: string | undefined | null;
					testField4: string;
					testField?: string | undefined | null;
					testField2?: number | undefined | null;
				};
				session: Session;
			} | null;
			isPending: boolean;
			error: BetterFetchError | null;
			refetch: (
				queryParams?: { query?: SessionQueryParams } | undefined,
			) => void;
		}>();
	});

	it("should support refetch with query parameters - solid", () => {
		const client = createSolidClient({
			plugins: [testClientPlugin()],
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl: async (url, init) => {
					return new Response();
				},
			},
		});

		type UseSessionReturn = ReturnType<ReturnType<typeof client.useSession>>;
		expectTypeOf<UseSessionReturn>().toMatchTypeOf<{
			data: {
				user: {
					id: string;
					email: string;
					emailVerified: boolean;
					name: string;
					createdAt: Date;
					updatedAt: Date;
					image?: string | undefined | null;
					testField4: string;
					testField?: string | undefined | null;
					testField2?: number | undefined | null;
				};
				session: Session;
			} | null;
			isPending: boolean;
			isRefetching: boolean;
			error: BetterFetchError | null;
			refetch: (
				queryParams?: { query?: SessionQueryParams } | undefined,
			) => Promise<void>;
		}>();
	});

	it("should support refetch with query parameters - svelte", () => {
		const client = createSvelteClient({
			plugins: [testClientPlugin()],
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl: async (url, init) => {
					return new Response();
				},
			},
		});

		type UseSessionAtom = ReturnType<typeof client.useSession>;
		type UseSessionReturn = ReturnType<UseSessionAtom["get"]>;
		expectTypeOf<UseSessionReturn>().toMatchTypeOf<{
			data: {
				user: {
					id: string;
					email: string;
					emailVerified: boolean;
					name: string;
					createdAt: Date;
					updatedAt: Date;
					image?: string | undefined | null;
					testField4: string;
					testField?: string | undefined | null;
					testField2?: number | undefined | null;
				};
				session: Session;
			} | null;
			isPending: boolean;
			isRefetching: boolean;
			error: BetterFetchError | null;
			refetch: (
				queryParams?: { query?: SessionQueryParams } | undefined,
			) => Promise<void>;
		}>();
	});

	it("should support refetch with query parameters - vue", () => {
		const client = createVueClient({
			plugins: [testClientPlugin()],
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl: async (url, init) => {
					return new Response();
				},
			},
		});

		// Test the function signature directly to avoid overload resolution issues
		expectTypeOf(client.useSession).toMatchTypeOf<
			() => Readonly<
				Ref<{
					data: {
						user: {
							id: string;
							email: string;
							emailVerified: boolean;
							name: string;
							createdAt: Date;
							updatedAt: Date;
							image?: string | undefined | null;
							testField4: string;
							testField?: string | undefined | null;
							testField2?: number | undefined | null;
						};
						session: Session;
					} | null;
					isPending: boolean;
					isRefetching: boolean;
					error: BetterFetchError | null;
					refetch: (
						queryParams?: { query?: SessionQueryParams } | undefined,
					) => Promise<void>;
				}>
			>
		>();
	});

	it("should support refetch with query parameters - vanilla", () => {
		const client = createVanillaClient({
			plugins: [testClientPlugin()],
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl: async (url, init) => {
					return new Response();
				},
			},
		});

		type UseSessionAtom = typeof client.useSession;
		type UseSessionReturn = ReturnType<UseSessionAtom["get"]>;
		expectTypeOf<UseSessionReturn>().toMatchTypeOf<{
			data: {
				user: {
					id: string;
					email: string;
					emailVerified: boolean;
					name: string;
					createdAt: Date;
					updatedAt: Date;
					image?: string | undefined | null;
					testField4: string;
					testField?: string | undefined | null;
					testField2?: number | undefined | null;
				};
				session: Session;
			} | null;
			isPending: boolean;
			isRefetching: boolean;
			error: BetterFetchError | null;
			refetch: (
				queryParams?: { query?: SessionQueryParams } | undefined,
			) => Promise<void>;
		}>();
	});

	it("should infer $ERROR_CODES with multiple plugins", () => {
		const client = createReactClient({
			plugins: [
				organizationClient(),
				twoFactorClient(),
				emailOTPClient(),
				adminClient(),
				multiSessionClient(),
				deviceAuthorizationClient(),
				testClientPlugin(),
				testClientPlugin2(),
			],
		});

		// Should have organization error codes
		expectTypeOf(
			client.$ERROR_CODES.ORGANIZATION_NOT_FOUND.code,
		).toEqualTypeOf<"ORGANIZATION_NOT_FOUND">();

		// Should have two-factor error codes
		expectTypeOf(
			client.$ERROR_CODES.OTP_HAS_EXPIRED.code,
		).toEqualTypeOf<"OTP_HAS_EXPIRED">();

		// Should have email-otp error codes
		expectTypeOf(
			client.$ERROR_CODES.INVALID_EMAIL.code,
		).toEqualTypeOf<"INVALID_EMAIL">();

		// Should have admin error codes
		expectTypeOf(
			client.$ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_REVOKE_USERS_SESSIONS.code,
		).toEqualTypeOf<"YOU_ARE_NOT_ALLOWED_TO_REVOKE_USERS_SESSIONS">();

		// Should have multi-session error codes
		expectTypeOf(
			client.$ERROR_CODES.INVALID_SESSION_TOKEN.code,
		).toEqualTypeOf<"INVALID_SESSION_TOKEN">();

		// Should have device-authorization error codes
		expectTypeOf(
			client.$ERROR_CODES.INVALID_DEVICE_CODE.code,
		).toEqualTypeOf<"INVALID_DEVICE_CODE">();

		// Should have base error codes
		expectTypeOf(
			client.$ERROR_CODES.USER_NOT_FOUND.code,
		).toEqualTypeOf<"USER_NOT_FOUND">();
	});
});

describe("plugin actions deep merge", () => {
	it("should merge actions from multiple plugins with same top-level key", async () => {
		const client = createVanillaClient({
			plugins: [testDeepMergePluginA(), testDeepMergePluginB()],
			fetchOptions: {
				customFetchImpl: async () => new Response(),
				baseURL: "http://localhost:3000",
			},
		});

		// Both methods should be accessible under signIn
		expect(typeof client.signIn.methodA).toBe("function");
		expect(typeof client.signIn.methodB).toBe("function");

		// Both methods should work correctly
		const resultA = await client.signIn.methodA();
		const resultB = await client.signIn.methodB();
		expect(resultA).toEqual({ success: true, method: "A" });
		expect(resultB).toEqual({ success: true, method: "B" });
	});

	it("should preserve first plugin methods when second plugin adds to same key", async () => {
		// Order matters: A first, then B
		const clientAB = createVanillaClient({
			plugins: [testDeepMergePluginA(), testDeepMergePluginB()],
			fetchOptions: {
				customFetchImpl: async () => new Response(),
				baseURL: "http://localhost:3000",
			},
		});

		// Order reversed: B first, then A
		const clientBA = createVanillaClient({
			plugins: [testDeepMergePluginB(), testDeepMergePluginA()],
			fetchOptions: {
				customFetchImpl: async () => new Response(),
				baseURL: "http://localhost:3000",
			},
		});

		// Both orders should have both methods
		expect(typeof clientAB.signIn.methodA).toBe("function");
		expect(typeof clientAB.signIn.methodB).toBe("function");
		expect(typeof clientBA.signIn.methodA).toBe("function");
		expect(typeof clientBA.signIn.methodB).toBe("function");
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11284
 */
describe("client network failure handling", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("returns { data: null, error } and invokes onError on network failure", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn().mockRejectedValue(new TypeError("Failed to fetch")),
		);
		const globalOnError = vi.fn();
		const callOnError = vi.fn();

		const client = createVanillaClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				onError: globalOnError,
			},
		});

		const result = await client.signIn.email(
			{
				email: "test@example.com",
				password: "password1234",
			},
			{
				onError: callOnError,
			},
		);

		expect(result).toEqual({
			data: null,
			error: expect.objectContaining({
				status: 0,
			}),
		});
		expect(globalOnError).toHaveBeenCalledWith(
			expect.objectContaining({
				error: expect.objectContaining({ status: 0 }),
			}),
		);
		expect(callOnError).toHaveBeenCalledWith(
			expect.objectContaining({
				error: expect.objectContaining({ status: 0 }),
			}),
		);
	});

	it("retries network failures when retry is configured", async () => {
		const fetchMock = vi
			.fn()
			.mockRejectedValueOnce(new TypeError("Failed to fetch"))
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ user: { id: "1" } }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
			);
		vi.stubGlobal("fetch", fetchMock);

		const client = createVanillaClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				retry: {
					type: "linear",
					attempts: 1,
					delay: 1,
				},
			},
		});

		const result = await client.signIn.email({
			email: "test@example.com",
			password: "password1234",
		});

		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(result).toEqual({
			data: { user: { id: "1" } },
			error: null,
		});
	});

	it("throws BetterFetchError with status 0 when throw is true", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn().mockRejectedValue(new TypeError("Failed to fetch")),
		);
		const onError = vi.fn();

		const client = createVanillaClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				throw: true,
				onError,
			},
		});

		const error = await client.signIn
			.email({
				email: "test@example.com",
				password: "password1234",
			})
			.catch((err) => err);

		expect(error).toBeInstanceOf(BetterFetchError);
		expect(error).toMatchObject({ status: 0 });
		expect(onError).toHaveBeenCalledWith(
			expect.objectContaining({
				error: expect.objectContaining({ status: 0 }),
			}),
		);
	});

	it("preserves caller abort rejection (default and custom reason) without invoking onError", async () => {
		const onError = vi.fn();
		const defaultController = new AbortController();
		const customController = new AbortController();
		const customReason = "cancelled-by-caller";

		const fetchMock = vi
			.fn()
			.mockImplementationOnce(async () => {
				defaultController.abort();
				throw defaultController.signal.reason;
			})
			.mockImplementationOnce(async () => {
				customController.abort(customReason);
				throw customController.signal.reason;
			});
		vi.stubGlobal("fetch", fetchMock);

		const client = createVanillaClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				onError,
			},
		});

		await expect(
			client.signIn.email(
				{
					email: "test@example.com",
					password: "password1234",
				},
				{
					signal: defaultController.signal,
				},
			),
		).rejects.toThrow();

		await expect(
			client.signIn.email(
				{
					email: "test@example.com",
					password: "password1234",
				},
				{
					signal: customController.signal,
				},
			),
		).rejects.toBe(customReason);

		expect(onError).not.toHaveBeenCalled();
	});

	it("preserves AbortError rejection even without a caller AbortSignal", async () => {
		const abortError = new DOMException(
			"The operation was aborted",
			"AbortError",
		);
		vi.stubGlobal("fetch", vi.fn().mockRejectedValue(abortError));
		const onError = vi.fn();

		const client = createVanillaClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				onError,
			},
		});

		await expect(
			client.signIn.email({
				email: "test@example.com",
				password: "password1234",
			}),
		).rejects.toBe(abortError);
		expect(onError).not.toHaveBeenCalled();
	});

	it("preserves a valid GET session and marks it stale when deferred POST refresh fails over the network", async () => {
		vi.useFakeTimers();
		const methods: string[] = [];
		let resolveInitialGet: ((response: Response) => void) | undefined;
		const makeNeedsRefreshResponse = () =>
			new Response(
				JSON.stringify({
					needsRefresh: true,
					session: {
						id: "session-1",
						expiresAt: new Date(Date.now() + 60_000),
					},
					user: { id: "user-1" },
				}),
				{
					status: 200,
					headers: { "content-type": "application/json" },
				},
			);
		const fetchMock = vi.fn(
			async (_input: RequestInfo | URL, init?: RequestInit) => {
				const method = init?.method ?? "GET";
				methods.push(method);
				if (method === "GET" && !resolveInitialGet) {
					return new Promise<Response>((resolve) => {
						resolveInitialGet = resolve;
					});
				}
				if (method === "POST") {
					throw new TypeError("Failed to fetch");
				}
				return makeNeedsRefreshResponse();
			},
		);
		vi.stubGlobal("fetch", fetchMock);

		const client = createVanillaClient({
			baseURL: "http://localhost:3000",
		});
		const sessionAtom = client.useSession;

		try {
			// Unmount while the initial GET is still in flight so STORE_UNMOUNT_DELAY
			// elapses before settleFlight runs; a wrongly "fresh" outcome would then
			// still be within freshUntil on immediate remount and skip the second GET.
			const unsubscribeFirst = sessionAtom.listen(() => {});
			await vi.advanceTimersByTimeAsync(0);
			unsubscribeFirst();
			await vi.advanceTimersByTimeAsync(STORE_UNMOUNT_DELAY);

			if (!resolveInitialGet) {
				throw new Error("Initial GET request did not start");
			}
			resolveInitialGet(makeNeedsRefreshResponse());
			await vi.advanceTimersByTimeAsync(0);

			expect(sessionAtom.get().data?.session.id).toBe("session-1");
			expect(sessionAtom.get().error).toBeNull();
			expect(methods).toEqual(["GET", "POST"]);

			const unsubscribeSecond = sessionAtom.listen(() => {});
			await vi.advanceTimersByTimeAsync(0);

			expect(methods).toEqual(["GET", "POST", "GET", "POST"]);
			unsubscribeSecond();
		} finally {
			vi.useRealTimers();
		}
	});
});
