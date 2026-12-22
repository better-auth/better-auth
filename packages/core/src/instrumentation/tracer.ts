import type { Span } from "@opentelemetry/api";
import type { BetterAuthOptions } from "../types";
import { getOpenTelemetryAPI } from "./api";
import { ATTR_HTTP_RESPONSE_STATUS_CODE } from "./attributes";
import { noopWithSpan } from "./noop";

const INSTRUMENTATION_SCOPE = "better-auth";
const INSTRUMENTATION_VERSION = import.meta.env?.BETTER_AUTH_VERSION ?? "1.0.0";

/**
 * Returns the HTTP status code of an APIError, or `undefined` for any other
 * thrown value.
 */
function getAPIErrorStatusCode(err: unknown): number | undefined {
	if (
		err != null &&
		typeof err === "object" &&
		"name" in err &&
		err.name === "APIError" &&
		"statusCode" in err &&
		typeof err.statusCode === "number"
	) {
		return err.statusCode;
	}
	return undefined;
}

/**
 * Better Auth throws APIErrors for flow control, so a thrown APIError is not
 * always a failure:
 *
 * - 3xx: `throw ctx.redirect(url)` (e.g. OAuth callbacks).
 * - 4xx: the request was refused (e.g. an expired token). The span status stays
 *   unset. OpenTelemetry requires this only for server spans, but we apply it to
 *   every span so that a refusal looks the same at each level.
 *
 * @see https://opentelemetry.io/docs/specs/semconv/http/http-spans/#status
 */
function endSpanWithError(span: Span, err: unknown) {
	const { SpanStatusCode } = getOpenTelemetryAPI();
	const statusCode = getAPIErrorStatusCode(err);
	if (statusCode !== undefined && statusCode >= 300 && statusCode < 500) {
		span.setAttribute(ATTR_HTTP_RESPONSE_STATUS_CODE, statusCode);
		if (statusCode < 400) {
			span.setStatus({ code: SpanStatusCode.OK });
		}
	} else {
		span.recordException(err as Error);
		span.setStatus({
			code: SpanStatusCode.ERROR,
			message: String((err as Error)?.message ?? err),
		});
	}
	span.end();
}

/**
 * Creates a child span whose lifetime is bound to the execution of the given function
 *
 * @param name - The name of the span.
 * @param attributes - The attributes of the span.
 * @param fn - The function to execute within the span.
 * @returns The result of the function.
 */
export function withSpan<T>(
	name: string,
	attributes: Record<string, string | number | boolean>,
	fn: () => T,
): T;
export function withSpan<T>(
	name: string,
	attributes: Record<string, string | number | boolean>,
	fn: () => Promise<T>,
): Promise<T>;
export function withSpan<T>(
	name: string,
	attributes: Record<string, string | number | boolean>,
	fn: () => T | Promise<T>,
): T | Promise<T> {
	const { trace } = getOpenTelemetryAPI();
	const tracer = trace.getTracer(
		INSTRUMENTATION_SCOPE,
		INSTRUMENTATION_VERSION,
	);

	return tracer.startActiveSpan(name, { attributes }, (span) => {
		try {
			const result = fn();
			if (result instanceof Promise) {
				return result
					.then((value) => {
						span.end();
						return value;
					})
					.catch((err) => {
						endSpanWithError(span, err);
						throw err;
					}) as Promise<T>;
			}
			span.end();
			return result;
		} catch (err) {
			endSpanWithError(span, err);
			throw err;
		}
	});
}

/**
 * Selects the span runner for an auth instance.
 */
export function createWithSpan(options: BetterAuthOptions): typeof withSpan {
	return options.experimental?.instrumentation?.enabled === false
		? noopWithSpan
		: withSpan;
}
