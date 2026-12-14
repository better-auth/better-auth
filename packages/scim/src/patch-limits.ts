import { BetterAuthError } from "@better-auth/core/error";
import type { SCIMPatchOptions } from "./configuration";
import { createSCIMError } from "./scim-error";

export interface ResolvedSCIMPatchOptions {
	readonly maxDocumentBytes: number;
	readonly maxOperations: number;
	readonly maxTargets: number;
	readonly maxPathLength: number;
}

export const DEFAULT_SCIM_PATCH_OPTIONS: ResolvedSCIMPatchOptions = {
	maxDocumentBytes: 1_048_576,
	maxOperations: 2_000,
	maxTargets: 4_000,
	maxPathLength: 1_024,
};

/** Maximum JSON nesting depth accepted inside SCIM request and PATCH values. */
export const SCIM_MAX_VALUE_DEPTH = 32;

/** Minimum HTTP body ceiling for SCIM POST and PUT resource documents. */
export const SCIM_MIN_RESOURCE_DOCUMENT_BYTES = 1_048_576;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function resolveSCIMPatchOptions(
	options?: SCIMPatchOptions,
): ResolvedSCIMPatchOptions {
	if (options === undefined) return DEFAULT_SCIM_PATCH_OPTIONS;
	if (!isRecord(options)) {
		throw new BetterAuthError("SCIM patch options must be an object.");
	}
	const limit = (name: keyof SCIMPatchOptions): number => {
		const value = options[name];
		if (value === undefined) return DEFAULT_SCIM_PATCH_OPTIONS[name];
		if (
			typeof value !== "number" ||
			!Number.isSafeInteger(value) ||
			value < 1
		) {
			throw new BetterAuthError(
				`SCIM patch.${name} must be a positive integer.`,
			);
		}
		return value;
	};
	return {
		maxDocumentBytes: limit("maxDocumentBytes"),
		maxOperations: limit("maxOperations"),
		maxTargets: limit("maxTargets"),
		maxPathLength: limit("maxPathLength"),
	};
}

function payloadTooLargeError(maxBytes: number) {
	return createSCIMError("PAYLOAD_TOO_LARGE", {
		detail: `SCIM request body exceeds the maximum size of ${maxBytes} bytes`,
	});
}

function parseContentLength(header: string | null): number | undefined {
	if (!header) return undefined;
	const trimmed = header.trim();
	if (!/^\d+$/.test(trimmed)) return undefined;
	const parsed = Number(trimmed);
	return Number.isSafeInteger(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

/**
 * Read and parse an HTTP SCIM JSON body while enforcing a hard UTF-8 byte cap
 * before decoding or JSON parsing.
 */
export async function readBoundedSCIMRequestBody(
	request: Request,
	maxBytes: number,
): Promise<unknown> {
	const contentLength = parseContentLength(
		request.headers.get("content-length"),
	);
	// Stop reading at the limit. Cancelling the body can close the Node
	// request socket before the SCIM 413 response is written.
	if (contentLength !== undefined && contentLength > maxBytes) {
		throw payloadTooLargeError(maxBytes);
	}

	const stream = request.body;
	if (!stream) {
		throw createSCIMError("BAD_REQUEST", {
			detail: "SCIM request body must contain valid JSON",
			scimType: "invalidSyntax",
		});
	}

	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let totalBytes = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			totalBytes += value.byteLength;
			if (totalBytes > maxBytes) {
				throw payloadTooLargeError(maxBytes);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}

	const combined = new Uint8Array(totalBytes);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}

	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(combined);
	} catch {
		throw createSCIMError("BAD_REQUEST", {
			detail: "SCIM request body must contain valid UTF-8 JSON",
			scimType: "invalidSyntax",
		});
	}

	try {
		return JSON.parse(text);
	} catch {
		throw createSCIMError("BAD_REQUEST", {
			detail: "SCIM request body must contain valid JSON",
			scimType: "invalidSyntax",
		});
	}
}

function measureJsonStringBytes(value: string, remaining: number): number {
	// Opening and closing quotes.
	let bytes = 2;
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code === 0x22 || code === 0x5c) {
			bytes += 2;
		} else if (code < 0x20) {
			bytes +=
				code === 0x08 ||
				code === 0x09 ||
				code === 0x0a ||
				code === 0x0c ||
				code === 0x0d
					? 2
					: 6;
		} else if (code < 0x80) {
			bytes += 1;
		} else if (code < 0x800) {
			bytes += 2;
		} else if (code >= 0xd800 && code <= 0xdbff) {
			const next = value.charCodeAt(index + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				bytes += 4;
				index++;
			} else {
				bytes += 6;
			}
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			bytes += 6;
		} else {
			bytes += 3;
		}
		if (bytes > remaining) return bytes;
	}
	return bytes;
}

/**
 * Measure compact JSON UTF-8 size iteratively for direct `auth.api.*` calls,
 * aborting immediately once `maxBytes` is exceeded without allocating a full
 * serialized string.
 */
export function assertBoundedPatchJsonBytes(
	value: unknown,
	maxBytes: number,
): void {
	type StackFrame =
		| { kind: "value"; value: unknown }
		| { kind: "leave"; container: object };

	let totalBytes = 0;
	const charge = (bytes: number): void => {
		totalBytes += bytes;
		if (totalBytes > maxBytes) throw payloadTooLargeError(maxBytes);
	};

	const active = new Set<object>();
	const stack: StackFrame[] = [{ kind: "value", value }];

	while (stack.length > 0) {
		const frame = stack.pop();
		if (!frame) break;
		if (frame.kind === "leave") {
			active.delete(frame.container);
			continue;
		}

		const current = frame.value;
		if (current === null || current === undefined) {
			charge(4);
			continue;
		}
		switch (typeof current) {
			case "boolean":
				charge(current ? 4 : 5);
				break;
			case "number":
				charge(Number.isFinite(current) ? String(current).length : 4);
				break;
			case "string":
				charge(measureJsonStringBytes(current, maxBytes - totalBytes));
				break;
			case "object": {
				if (current instanceof Date) {
					charge(26);
					break;
				}
				if (active.has(current)) {
					throw createSCIMError("BAD_REQUEST", {
						detail: "SCIM PATCH body cannot contain circular references",
						scimType: "invalidValue",
					});
				}
				active.add(current);
				stack.push({ kind: "leave", container: current });
				if (Array.isArray(current)) {
					charge(2);
					if (current.length > 1) charge(current.length - 1);
					for (let index = current.length - 1; index >= 0; index--) {
						stack.push({ kind: "value", value: current[index] });
					}
				} else {
					charge(2);
					const entries = Object.entries(current as Record<string, unknown>);
					let written = 0;
					for (let index = entries.length - 1; index >= 0; index--) {
						const entry = entries[index];
						if (!entry) continue;
						const [key, entryValue] = entry;
						if (entryValue === undefined) continue;
						if (written > 0) charge(1);
						written++;
						charge(measureJsonStringBytes(key, maxBytes - totalBytes) + 1);
						stack.push({ kind: "value", value: entryValue });
					}
				}
				break;
			}
			default:
				throw createSCIMError("BAD_REQUEST", {
					detail: "SCIM PATCH body must contain JSON-compatible values",
					scimType: "invalidValue",
				});
		}
	}
}

export interface SCIMPatchBudget {
	readonly limits: ResolvedSCIMPatchOptions;
	checkOperationsCount(count: number): void;
	checkPathLength(path: string): void;
	chargeTargets(count: number): void;
	inspectValue(value: unknown, maxDepth?: number): void;
}

/**
 * Shared aggregate budget enforcing PATCH operation count, path length,
 * target count, and nesting depth across a single request.
 */
export function createSCIMPatchBudget(
	limits: ResolvedSCIMPatchOptions,
): SCIMPatchBudget {
	let targetCount = 0;
	let visitedNodes = 0;
	const maxVisitedNodes = Math.max(limits.maxTargets * 16, 65_536);

	return {
		limits,
		checkOperationsCount(count: number): void {
			if (count > limits.maxOperations) {
				throw createSCIMError("BAD_REQUEST", {
					detail: `SCIM PATCH exceeds the maximum of ${limits.maxOperations} operations`,
					scimType: "tooMany",
				});
			}
		},
		checkPathLength(path: string): void {
			if (path.length > limits.maxPathLength) {
				throw createSCIMError("BAD_REQUEST", {
					detail: `SCIM PATCH path exceeds the maximum length of ${limits.maxPathLength} characters`,
					scimType: "invalidPath",
				});
			}
		},
		chargeTargets(count: number): void {
			targetCount += count;
			if (targetCount > limits.maxTargets) {
				throw createSCIMError("BAD_REQUEST", {
					detail: `SCIM PATCH exceeds the maximum of ${limits.maxTargets} targets`,
					scimType: "tooMany",
				});
			}
		},
		inspectValue(value: unknown, maxDepth = SCIM_MAX_VALUE_DEPTH): void {
			const throwTooManyValueEntries = (): never => {
				throw createSCIMError("BAD_REQUEST", {
					detail: `SCIM PATCH exceeds the maximum of ${maxVisitedNodes} value entries`,
					scimType: "tooMany",
				});
			};
			const stack: Array<{ value: unknown; depth: number }> = [
				{ value, depth: 0 },
			];
			while (stack.length > 0) {
				const frame = stack.pop();
				if (!frame) break;
				visitedNodes++;
				if (visitedNodes > maxVisitedNodes) {
					throwTooManyValueEntries();
				}
				const current = frame.value;
				if (typeof current !== "object" || current === null) continue;
				if (frame.depth >= maxDepth) {
					throw createSCIMError("BAD_REQUEST", {
						detail: `SCIM PATCH value exceeds maximum nesting depth of ${maxDepth}`,
						scimType: "invalidValue",
					});
				}
				const values: unknown[] = Array.isArray(current)
					? current
					: Object.values(current);
				if (visitedNodes + stack.length + values.length > maxVisitedNodes) {
					throwTooManyValueEntries();
				}
				for (let index = values.length - 1; index >= 0; index--) {
					stack.push({ value: values[index], depth: frame.depth + 1 });
				}
			}
		},
	};
}

/**
 * Enforce PATCH aggregate bounds across `Operations` in one linear pass and
 * return `body` itself when no operation value changes.
 */
export function prepareSCIMPatchBody(
	body: unknown,
	limits: ResolvedSCIMPatchOptions,
	prepareOperation: (operation: {
		trimmedPath: string | undefined;
		value: unknown;
		budget: SCIMPatchBudget;
	}) => unknown,
): unknown {
	if (!isRecord(body) || !Array.isArray(body.Operations)) return body;
	const budget = createSCIMPatchBudget(limits);
	budget.checkOperationsCount(body.Operations.length);

	let changed = false;
	const normalizedOperations: unknown[] = [];

	for (const operation of body.Operations) {
		if (
			!isRecord(operation) ||
			(operation.path !== undefined && typeof operation.path !== "string")
		) {
			budget.chargeTargets(1);
			normalizedOperations.push(operation);
			continue;
		}

		const rawPath = operation.path;
		if (rawPath !== undefined) {
			budget.checkPathLength(rawPath);
		}

		const nextValue = prepareOperation({
			trimmedPath: rawPath?.trim(),
			value: operation.value,
			budget,
		});
		if (nextValue !== operation.value) {
			changed = true;
			normalizedOperations.push({ ...operation, value: nextValue });
		} else {
			normalizedOperations.push(operation);
		}
	}

	return changed ? { ...body, Operations: normalizedOperations } : body;
}

/**
 * Validate value depth, entry key lengths, and target counts for a pathless
 * PATCH operation value. Returns true when `value` is a record eligible for
 * attribute canonicalization.
 */
export function inspectPathlessSCIMPatchValue(
	value: unknown,
	budget: SCIMPatchBudget,
	countEntryTargets: (entryValue: unknown, key: string) => number,
): value is Record<string, unknown> {
	if (value !== undefined) {
		budget.inspectValue(value);
	}
	if (!isRecord(value)) {
		budget.chargeTargets(1);
		return false;
	}
	const entries = Object.entries(value);
	if (entries.length === 0) {
		budget.chargeTargets(1);
		return true;
	}
	for (const [key, entryValue] of entries) {
		budget.checkPathLength(key);
		budget.chargeTargets(countEntryTargets(entryValue, key));
	}
	return true;
}
