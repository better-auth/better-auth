import type { IncomingHttpHeaders } from "node:http";
import { toNodeHandler as toNode } from "better-call/node";
import type { Auth } from "../types";

export const toNodeHandler = (
	auth:
		| {
				handler: Auth["handler"];
		  }
		| Auth["handler"],
) => {
	const handler = "handler" in auth ? auth.handler : auth;
	return toNode(async (request) => {
		const response = await handler(request);
		if (response.status === 413 && request.body) {
			// Ending the response mid-upload can stall a backpressured Node client.
			// Give pending writes a second to finish before closing the connection.
			try {
				await request.body.pipeTo(new WritableStream(), {
					signal: AbortSignal.timeout(1_000),
					preventCancel: true,
				});
			} catch {
				// A locked, stalled, or errored stream cannot be drained for reuse.
				const closing = new Response(response.body, response);
				closing.headers.set("connection", "close");
				return closing;
			}
		}
		return response;
	});
};

export function fromNodeHeaders(nodeHeaders: IncomingHttpHeaders): Headers {
	const webHeaders = new Headers();
	for (const [key, value] of Object.entries(nodeHeaders)) {
		if (value !== undefined) {
			if (Array.isArray(value)) {
				value.forEach((v) => webHeaders.append(key, v));
			} else {
				webHeaders.set(key, value);
			}
		}
	}
	return webHeaders;
}
