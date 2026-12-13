import type { IncomingMessage } from "node:http";
import { Agent, get, request } from "node:http";
import { text } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createHttpTestServer } from "better-auth/test";
import { expect, it, onTestFinished } from "vitest";
import { toNodeHandler } from "./node";

async function startUpload(onUpload?: (request: Request) => Promise<void>) {
	const server = await createHttpTestServer();
	const agent = new Agent({ keepAlive: true, maxSockets: 1 });
	server.setRequestHandler(
		toNodeHandler(async (req) => {
			if (req.method === "GET") return new Response("OK");
			await onUpload?.(req);
			return new Response("Too large", { status: 413 });
		}),
	);
	const response = Promise.withResolvers<IncomingMessage>();
	const upload = request(
		server.url,
		{ agent, method: "POST", headers: { "content-type": "application/json" } },
		response.resolve,
	);
	upload.on("error", response.reject);
	onTestFinished(async () => {
		agent.destroy();
		upload.destroy();
		server.server.closeAllConnections();
		await server.close();
	});
	async function nextRequestReusesSocket(result: IncomingMessage) {
		const socket = result.socket;
		expect(await text(result)).toBe("Too large");
		const next = Promise.withResolvers<IncomingMessage>();
		get(server.url, { agent }, next.resolve).on("error", next.reject);
		const reply = await next.promise;
		const reused = reply.socket === socket;
		expect(reply.statusCode).toBe(200);
		expect(await text(reply)).toBe("OK");
		return reused;
	}
	return { upload, response: response.promise, nextRequestReusesSocket };
}

it("lets a backpressured client finish its upload when returning 413", async () => {
	const { upload, response, nextRequestReusesSocket } = await startUpload();
	async function* body() {
		const chunk = new Uint8Array(65_536);
		for (let i = 0; i < 8; i++) {
			yield chunk;
			await delay(5);
		}
	}
	const [result] = await Promise.all([response, pipeline(body(), upload)]);
	expect(result.statusCode).toBe(413);
	expect(result.headers.connection).toBe("keep-alive");
	expect(await nextRequestReusesSocket(result)).toBe(true);
});

it("returns 413 and closes the connection if the upload never finishes", async () => {
	const { upload, response, nextRequestReusesSocket } = await startUpload();
	upload.write("{");
	const result = await response;
	expect(result.statusCode).toBe(413);
	expect(result.headers.connection).toBe("close");
	expect(await nextRequestReusesSocket(result)).toBe(false);
});

it("closes the connection when a handler keeps a partial upload locked", async () => {
	const { upload, response, nextRequestReusesSocket } = await startUpload(
		async (req) => {
			await req.body?.getReader().read();
		},
	);
	upload.write("{");
	const result = await response;
	expect(result.statusCode).toBe(413);
	expect(result.headers.connection).toBe("close");
	expect(await nextRequestReusesSocket(result)).toBe(false);
});
