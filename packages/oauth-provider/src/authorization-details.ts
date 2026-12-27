import type { GenericEndpointContext } from "@better-auth/core";
import { APIError } from "better-auth/api";
import * as z from "zod";
import type {
	OAuthAuthorizationDetail,
	OAuthAuthorizationDetailsType,
	SchemaClient,
	Scope,
} from "./types";

// RFC 9396 §2 and §2.2: a `type` and, when present, well-typed common fields.
const detailsSchema = z.array(
	z.looseObject({
		type: z.string(),
		locations: z.array(z.string()).optional(),
		actions: z.array(z.string()).optional(),
		datatypes: z.array(z.string()).optional(),
		identifier: z.string().optional(),
		privileges: z.array(z.string()).optional(),
	}),
);

/** RFC 9396 §10 client metadata: the types a client will request. */
export const DETAILS_TYPES_FIELD = "authorization_details_types";

const typesSchema = z.array(z.string());

/**
 * The types a client registered, or `undefined` when it may request any.
 * A present but malformed value allows no type, so the client cannot request
 * any configured detail type.
 */
export function getRegisteredDetailsTypes(
	metadata: Record<string, unknown> | undefined,
): string[] | undefined {
	if (!metadata || !Object.hasOwn(metadata, DETAILS_TYPES_FIELD)) {
		return undefined;
	}
	const parsed = typesSchema.safeParse(metadata[DETAILS_TYPES_FIELD]);
	return parsed.success ? parsed.data : [];
}

/**
 * Throws `invalid_client_metadata` when a client registers types that are not
 * a list of types this server supports.
 */
export function validateRegisteredDetailsTypes(
	metadata: Record<string, unknown> | undefined,
	supportedTypes: Iterable<string>,
) {
	const value = metadata?.[DETAILS_TYPES_FIELD];
	if (value === undefined) return;
	const types = typesSchema.safeParse(value);
	const supported = new Set(supportedTypes);
	if (!types.success || !types.data.every((type) => supported.has(type))) {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_client_metadata",
			error_description: `${DETAILS_TYPES_FIELD} must list types from authorization_details_types_supported`,
		});
	}
}

const invalidAuthorizationDetails = (
	description = "Invalid authorization_details",
): never => {
	throw new APIError("BAD_REQUEST", {
		error: "invalid_authorization_details",
		error_description: description,
	});
};

/**
 * Parses the form-encoded `authorization_details` (RFC 9396 §2), which a
 * request must send as a non-empty JSON array when it sends it at all.
 */
export function parseAuthorizationDetails(value: string): unknown {
	let details: unknown;
	try {
		details = JSON.parse(value);
	} catch {
		return invalidAuthorizationDetails();
	}
	if (Array.isArray(details) && details.length === 0) {
		return invalidAuthorizationDetails();
	}
	return details;
}

/**
 * Checks authorization details against RFC 9396 §2 and the configured types,
 * running each type's `validate`. Anything else fails with
 * `invalid_authorization_details` (RFC 9396 §5, §6).
 */
export async function validateAuthorizationDetails(
	details: unknown,
	input: {
		types: Record<string, OAuthAuthorizationDetailsType> | undefined;
		client: SchemaClient<Scope[]>;
		scopes: string[];
		resources?: string[] | undefined;
		ctx: GenericEndpointContext;
		/** When set, each detail's type must be among these. */
		allowedTypes?: string[] | undefined;
	},
): Promise<OAuthAuthorizationDetail[]> {
	const parsed = detailsSchema.safeParse(details);
	if (!parsed.success || parsed.data.length === 0) {
		return invalidAuthorizationDetails();
	}
	const types = input.types ?? {};
	for (const detail of parsed.data) {
		if (
			!Object.hasOwn(types, detail.type) ||
			(input.allowedTypes && !input.allowedTypes.includes(detail.type))
		) {
			return invalidAuthorizationDetails();
		}
		const valid = await types[detail.type]!.validate(
			detail,
			{
				client: input.client,
				scopes: input.scopes,
				resources: input.resources,
			},
			input.ctx,
		);
		if (!valid) return invalidAuthorizationDetails();
	}
	return parsed.data;
}
