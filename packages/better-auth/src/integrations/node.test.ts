import type { IncomingMessage } from "node:http";
import { request } from "node:http";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createHttpTestServer } from "better-auth/test";
import { expect, it, onTestFinished } from "vitest";
import { toNodeHandler } from "./node";

async function startUpload() {
	const server = await createHttpTestServer();
	server.setRequestHandler(
		toNodeHandler(async () => new Response("Too large", { status: 413 })),
	);
	const response = Promise.withResolvers<IncomingMessage>();
	const upload = request(
		server.url,
		{ method: "POST", headers: { "content-type": "application/json" } },
		response.resolve,
	);
	upload.on("error", response.reject);
	onTestFinished(async () => {
		upload.destroy();
		server.server.closeAllConnections();
		await server.close();
	});
	return { upload, response: response.promise };
}

it("lets a backpressured client finish its upload when returning 413", async () => {
	const { upload, response } = await startUpload();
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
});

it("returns 413 and closes the connection if the upload never finishes", async () => {
	const { upload, response } = await startUpload();
	upload.write("{");
	const result = await response;
	expect(result.statusCode).toBe(413);
	expect(result.headers.connection).toBe("close");
});
