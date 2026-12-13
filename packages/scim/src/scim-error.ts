import { APIError } from "@better-auth/core/error";
import type { Status } from "better-auth";
import { isAPIError } from "better-auth/api";
import { statusCodes } from "better-call";
import { createSCIMOpenAPIContent } from "./scim-metadata";

const SCIM_ERROR_SCHEMA =
	"urn:ietf:params:scim:api:messages:2.0:Error" as const;

export const SCIM_RESPONSE_MARKER = "x-better-auth-scim-response";

export type SCIMErrorType =
	| "invalidFilter"
	| "tooMany"
	| "uniqueness"
	| "mutability"
	| "invalidSyntax"
	| "invalidPath"
	| "noTarget"
	| "invalidValue"
	| "invalidVers"
	| "sensitive";

export interface SCIMErrorOptions {
	detail?: string;
	scimType?: SCIMErrorType;
	headers?: HeadersInit;
}

/**
 * Create a SCIM-compliant API error.
 *
 * See: https://datatracker.ietf.org/doc/html/rfc7644#section-3.12
 */
export function createSCIMError(
	status: keyof typeof statusCodes | Status = "INTERNAL_SERVER_ERROR",
	options: SCIMErrorOptions = {},
): APIError {
	const body = {
		schemas: [SCIM_ERROR_SCHEMA],
		status: (typeof status === "number"
			? status
			: statusCodes[status]
		).toString(),
		...(options.detail !== undefined ? { detail: options.detail } : {}),
		...(options.scimType !== undefined ? { scimType: options.scimType } : {}),
	};
	const headers = new Headers(options.headers);
	headers.set(SCIM_RESPONSE_MARKER, "1");
	const error = new APIError(status, body, headers);
	if (options.detail !== undefined) error.message = options.detail;
	return error;
}

/**
 * Keeps application-owned SCIM extension failures inside the SCIM error
 * contract while preserving the original exception as a non-response cause.
 */
export async function runSCIMApplicationCallback<Result>(
	callback: () => Result | Promise<Result>,
	detail: string,
): Promise<Result> {
	try {
		return await callback();
	} catch (error) {
		if (isAPIError(error)) throw error;
		const scimError = createSCIMError("INTERNAL_SERVER_ERROR", { detail });
		Object.defineProperty(scimError, "cause", {
			configurable: true,
			value: error,
		});
		throw scimError;
	}
}

const SCIMErrorOpenAPISchema = {
	type: "object",
	properties: {
		schemas: {
			type: "array",
			items: { type: "string" },
		},
		status: {
			type: "string",
		},
		detail: {
			type: "string",
		},
		scimType: {
			type: "string",
		},
	},
	required: ["schemas", "status"] as string[],
} as const;

export const SCIMErrorOpenAPISchemas = {
	"400": {
		description:
			"Bad Request. Usually due to missing parameters, or invalid parameters",
		content: createSCIMOpenAPIContent(SCIMErrorOpenAPISchema),
	},
	"401": {
		description: "Unauthorized. Due to missing or invalid authentication.",
		content: createSCIMOpenAPIContent(SCIMErrorOpenAPISchema),
	},
	"403": {
		description: "Forbidden. The authenticated principal lacks permission.",
		content: createSCIMOpenAPIContent(SCIMErrorOpenAPISchema),
	},
	"404": {
		description: "Not Found. The requested resource was not found.",
		content: createSCIMOpenAPIContent(SCIMErrorOpenAPISchema),
	},
	"409": {
		description: "Conflict. A resource uniqueness constraint was violated.",
		content: createSCIMOpenAPIContent(SCIMErrorOpenAPISchema),
	},
	"413": {
		description:
			"Payload Too Large. The request body exceeds the server limit.",
		content: createSCIMOpenAPIContent(SCIMErrorOpenAPISchema),
	},
	"415": {
		description: "Unsupported Media Type.",
		content: createSCIMOpenAPIContent(SCIMErrorOpenAPISchema),
	},
	"429": {
		description:
			"Too Many Requests. You have exceeded the rate limit. Try again later.",
		content: createSCIMOpenAPIContent(SCIMErrorOpenAPISchema),
	},
	"500": {
		description:
			"Internal Server Error. This is a problem with the server that you cannot fix.",
		content: createSCIMOpenAPIContent(SCIMErrorOpenAPISchema),
	},
	"501": {
		description:
			"Not Implemented. The database adapter has no native transaction support.",
		content: createSCIMOpenAPIContent(SCIMErrorOpenAPISchema),
	},
};
