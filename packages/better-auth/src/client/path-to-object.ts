import type {
	BetterAuthClientOptions,
	ClientFetchOption,
} from "@better-auth/core";
import type { SocialProviderList } from "@better-auth/core/social-providers";
import type { BetterFetchResponse } from "@better-fetch/fetch";
import type { Endpoint, InputContext, StandardSchemaV1 } from "better-call";
import type { User } from "../types";
import type {
	HasRequiredKeys,
	IsAny,
	Prettify,
	UnionToIntersection,
} from "../types/helper";
import type {
	InferAdditionalFromClient,
	InferSessionFromClient,
	InferUserFromClient,
} from "./types";

/**
 * Extract generic OAuth provider IDs from the client options.
 * Supports both `$InferAuth` (server type bridge) and client plugins
 * with `$InferServerPlugin`.
 */
type InferGenericOAuthProviderIds<O extends BetterAuthClientOptions> =
	| (O extends { $InferAuth: { options: { plugins: Array<infer P> } } }
			? P extends {
					id: "generic-oauth";
					options: { config: Array<{ providerId: infer ID }> };
				}
				? ID & string
				: never
			: never)
	| (O extends { plugins: Array<infer P> }
			? P extends {
					$InferServerPlugin: {
						id: "generic-oauth";
						options: { config: Array<{ providerId: infer ID }> };
					};
				}
				? ID & string
				: never
			: never);

type KeepNullishFromOriginal<Original, Replaced> =
	| Replaced
	| (undefined extends Original ? undefined : never)
	| (null extends Original ? null : never);

type ReplaceTopLevelField<
	Data,
	Field extends "user" | "session",
	Replaced,
> = Data extends object
	? Field extends keyof Data
		? Omit<Data, Field> & {
				[K in keyof Pick<Data, Field>]: KeepNullishFromOriginal<
					Data[K],
					Replaced
				>;
			}
		: Data
	: Data;

type ReplaceAuthUserAndSession<
	Data,
	ClientOpts extends BetterAuthClientOptions,
> = ReplaceTopLevelField<
	ReplaceTopLevelField<Data, "user", InferUserFromClient<ClientOpts>>,
	"session",
	InferSessionFromClient<ClientOpts>
>;

type MergeCustomSessionField<
	R extends object,
	Field extends "user" | "session",
	InferType,
> = Field extends keyof R
	? {
			[K in keyof Pick<R, Field>]: KeepNullishFromOriginal<
				R[K],
				NonNullable<R[K]> & InferType
			>;
		}
	: {};

type MergeCustomSessionWithInferred<
	R,
	ClientOpts extends BetterAuthClientOptions,
> = R extends object
	? Omit<R, "user" | "session"> &
			MergeCustomSessionField<R, "user", InferUserFromClient<ClientOpts>> &
			MergeCustomSessionField<R, "session", InferSessionFromClient<ClientOpts>>
	: never;

type RefineAuthResponse<
	Data,
	ClientOpts extends BetterAuthClientOptions,
> = Data extends { token: unknown } | { redirect: unknown }
	? // Only auth-like responses should get client-side user/session type refinement.
		ReplaceAuthUserAndSession<Data, ClientOpts>
	: Data;

type RefineAdditionalFieldsResponse<
	Data,
	ClientOpts extends BetterAuthClientOptions,
> = Data extends { users: Array<infer U> }
	? Omit<Data, "users"> & {
			users: Array<
				U & UnionToIntersection<InferAdditionalFromClient<ClientOpts, "user">>
			>;
		}
	: Data extends { user: infer U; session: infer S }
		? Omit<Data, "user" | "session"> & {
				user: U &
					UnionToIntersection<InferAdditionalFromClient<ClientOpts, "user">>;
				session: S &
					UnionToIntersection<InferAdditionalFromClient<ClientOpts, "session">>;
			}
		: Data extends { user: infer U }
			? Omit<Data, "user"> & {
					user: U &
						UnionToIntersection<InferAdditionalFromClient<ClientOpts, "user">>;
				}
			: Data extends { sessions: Array<infer S> }
				? Omit<Data, "sessions"> & {
						sessions: Array<
							S &
								UnionToIntersection<
									InferAdditionalFromClient<ClientOpts, "session">
								>
						>;
					}
				: Data extends User
					? Data &
							UnionToIntersection<InferAdditionalFromClient<ClientOpts, "user">>
					: Data;

export type CamelCase<S extends string> =
	S extends `${infer P1}-${infer P2}${infer P3}`
		? `${Lowercase<P1>}${Uppercase<P2>}${CamelCase<P3>}`
		: Lowercase<S>;

export type PathToObject<
	T extends string,
	Fn extends (...args: any[]) => any,
> = T extends `/${infer Segment}/${infer Rest}`
	? { [K in CamelCase<Segment>]: PathToObject<`/${Rest}`, Fn> }
	: T extends `/${infer Segment}`
		? { [K in CamelCase<Segment>]: Fn }
		: never;

export type InferSignUpEmailCtx<
	ClientOpts extends BetterAuthClientOptions,
	FetchOptions extends ClientFetchOption,
> = {
	email: string;
	name: string;
	password: string;
	image?: string | undefined;
	callbackURL?: string | undefined;
	fetchOptions?: FetchOptions | undefined;
} & UnionToIntersection<InferAdditionalFromClient<ClientOpts, "user", "input">>;

export type InferUserUpdateCtx<
	ClientOpts extends BetterAuthClientOptions,
	FetchOptions extends ClientFetchOption,
> = {
	image?: (string | null) | undefined;
	name?: string | undefined;
	fetchOptions?: FetchOptions | undefined;
} & Partial<
	UnionToIntersection<InferAdditionalFromClient<ClientOpts, "user", "input">>
>;

export type InferSessionUpdateCtx<
	ClientOpts extends BetterAuthClientOptions,
	FetchOptions extends ClientFetchOption,
> = {
	fetchOptions?: FetchOptions | undefined;
} & Partial<
	UnionToIntersection<InferAdditionalFromClient<ClientOpts, "session", "input">>
>;

type InferCtxQuery<
	C extends InputContext<any, any>,
	FetchOptions extends ClientFetchOption,
> =
	C["query"] extends Record<string, any>
		? {
				query: C["query"];
				fetchOptions?: FetchOptions | undefined;
			}
		: C["query"] extends Record<string, any> | undefined
			? {
					query?: C["query"] | undefined;
					fetchOptions?: FetchOptions | undefined;
				}
			: {
					fetchOptions?: FetchOptions | undefined;
				};

type InferBodyCtx<Body, FetchOptions extends ClientFetchOption> =
	Body extends Record<string, unknown>
		? Body & {
				fetchOptions?: FetchOptions | undefined;
			}
		: never;

type PrettifyUnion<T> = T extends unknown ? Prettify<T> : never;

type HasRequiredKeysInUnion<T> = true extends (
	T extends unknown
		? HasRequiredKeys<T>
		: never
)
	? true
	: false;

type HasRequiredCtx<
	C extends InputContext<any, any>,
	FetchOptions extends ClientFetchOption,
> =
	IsAny<C["body"]> extends true
		? HasRequiredKeysInUnion<InferCtx<C, FetchOptions>>
		: undefined extends C["body"]
			? HasRequiredKeysInUnion<InferCtxQuery<C, FetchOptions>>
			: HasRequiredKeysInUnion<InferCtx<C, FetchOptions>>;

export type InferCtx<
	C extends InputContext<any, any>,
	FetchOptions extends ClientFetchOption,
> =
	IsAny<C["body"]> extends true
		? InferCtxQuery<C, FetchOptions>
		: [NonNullable<C["body"]>] extends [never]
			? InferCtxQuery<C, FetchOptions>
			: NonNullable<C["body"]> extends Record<string, any>
				? InferBodyCtx<NonNullable<C["body"]>, FetchOptions>
				: InferCtxQuery<C, FetchOptions>;

export type MergeRoutes<T> = UnionToIntersection<T>;

export type InferRoute<API, COpts extends BetterAuthClientOptions> =
	API extends Record<string, infer T>
		? T extends Endpoint
			? T["options"]["metadata"] extends
					| {
							isAction: false;
					  }
					| {
							SERVER_ONLY: true;
					  }
					| {
							scope: "http";
					  }
					| {
							scope: "server";
					  }
				? {}
				: PathToObject<
						T["path"],
						T extends (ctx: infer C) => infer R
							? C extends InputContext<any, any>
								? <
										FetchOptions extends ClientFetchOption<
											Partial<C["body"]> & Record<string, any>,
											Partial<C["query"]> & Record<string, any>,
											C["params"]
										>,
									>(
										...data: HasRequiredCtx<C, FetchOptions> extends true
											? [
													PrettifyUnion<
														T["path"] extends `/sign-up/email`
															? InferSignUpEmailCtx<COpts, FetchOptions>
															: T["path"] extends `/sign-in/social`
																? Omit<
																		InferCtx<C, FetchOptions>,
																		"provider"
																	> & {
																		provider:
																			| SocialProviderList[number]
																			| InferGenericOAuthProviderIds<COpts>
																			| (string & {});
																		fetchOptions?: FetchOptions | undefined;
																	}
																: InferCtx<C, FetchOptions>
													>,
													FetchOptions?,
												]
											: [
													PrettifyUnion<
														T["path"] extends `/update-user`
															? InferUserUpdateCtx<COpts, FetchOptions>
															: T["path"] extends `/update-session`
																? InferSessionUpdateCtx<COpts, FetchOptions>
																: InferCtx<C, FetchOptions>
													>?,
													FetchOptions?,
												]
									) => Promise<
										BetterFetchResponse<
											T["options"]["metadata"] extends {
												CUSTOM_SESSION: boolean;
											}
												? MergeCustomSessionWithInferred<
														NonNullable<Awaited<R>>,
														COpts
													>
												: T["path"] extends "/get-session"
													? {
															user: InferUserFromClient<COpts>;
															session: InferSessionFromClient<COpts>;
														} | null
													: T["options"]["metadata"] extends {
																inferAdditionalFields: any;
															}
														? true extends T["options"]["metadata"]["inferAdditionalFields"]
															? RefineAdditionalFieldsResponse<
																	NonNullable<Awaited<R>>,
																	COpts
																>
															: RefineAuthResponse<
																	NonNullable<Awaited<R>>,
																	COpts
																>
														: RefineAuthResponse<
																NonNullable<Awaited<R>>,
																COpts
															>,
											T["options"]["error"] extends StandardSchemaV1
												? // InferOutput
													NonNullable<
														T["options"]["error"]["~standard"]["types"]
													>["output"]
												: {
														code?: string | undefined;
														message?: string | undefined;
													},
											FetchOptions["throw"] extends true
												? true
												: COpts["fetchOptions"] extends { throw: true }
													? true
													: false
										>
									>
								: never
							: never
					>
			: {}
		: never;

export type InferRoutes<
	API extends Record<string, unknown>,
	ClientOpts extends BetterAuthClientOptions,
> = MergeRoutes<InferRoute<API, ClientOpts>>;

export type ProxyRequest = {
	options?: ClientFetchOption<any, any> | undefined;
	query?: any | undefined;
	[key: string]: any;
};
