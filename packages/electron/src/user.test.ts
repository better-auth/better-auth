import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockNetFetch, mockIsDevelopment } = vi.hoisted(() => ({
	mockNetFetch: vi.fn<typeof fetch>(),
	mockIsDevelopment: vi.fn(() => false),
}));

vi.mock("electron", () => ({
	default: {
		net: {
			fetch: mockNetFetch,
		},
	},
}));

vi.mock("@better-auth/core/env", () => ({
	isDevelopment: mockIsDevelopment,
}));

vi.mock("@better-auth/core/utils/host", () => ({
	isPublicRoutableHost: (host: string) =>
		host === "cdn.example.com" || host === "evil.example.com",
	isLoopbackHost: (host: string) =>
		host === "localhost" || host === "127.0.0.1" || host === "[::1]",
}));

import { fetchUserImage } from "./user";

const PNG_HEADER = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
	0x49, 0x48, 0x44, 0x52,
]);

async function readStreamBytes(
	stream: ReadableStream<Uint8Array>,
): Promise<Uint8Array> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
		total += value.byteLength;
	}
	const combined = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return combined;
}

describe("fetchUserImage SSRF and redirect protections", () => {
	beforeEach(() => {
		mockNetFetch.mockReset();
		mockIsDevelopment.mockReturnValue(false);
	});

	it("returns null for non-public hosts in production", async () => {
		expect(
			await fetchUserImage(undefined, "http://169.254.169.254/latest/meta-data/"),
		).toBeNull();
		expect(
			await fetchUserImage(undefined, "http://127.0.0.1:3000/avatar.png"),
		).toBeNull();
		expect(mockNetFetch).not.toHaveBeenCalled();
	});

	it("allows only loopback non-public hosts in development", async () => {
		mockIsDevelopment.mockReturnValue(true);

		expect(
			await fetchUserImage(undefined, "http://169.254.169.254/latest/meta-data/"),
		).toBeNull();
		expect(
			await fetchUserImage(undefined, "http://10.0.0.1/avatar.png"),
		).toBeNull();
		expect(mockNetFetch).not.toHaveBeenCalled();

		mockNetFetch.mockResolvedValueOnce(
			new Response(PNG_HEADER, {
				status: 200,
				headers: { "content-type": "image/png" },
			}),
		);
		const result = await fetchUserImage(
			undefined,
			"http://localhost:3000/avatar.png",
		);
		expect(result?.mimeType).toBe("image/png");
		expect(await readStreamBytes(result!.stream)).toEqual(PNG_HEADER);
		expect(mockNetFetch).toHaveBeenCalledWith(
			"http://localhost:3000/avatar.png",
			expect.objectContaining({ redirect: "manual" }),
		);
	});

	it("returns null when net.fetch rejects a manual redirect", async () => {
		mockNetFetch.mockRejectedValueOnce(new TypeError("ERR_UNSAFE_REDIRECT"));

		expect(
			await fetchUserImage(undefined, "https://evil.example.com/avatar.png"),
		).toBeNull();
		expect(mockNetFetch).toHaveBeenCalledWith(
			"https://evil.example.com/avatar.png",
			expect.objectContaining({ redirect: "manual" }),
		);
	});

	it("rethrows non-redirect net.fetch failures", async () => {
		mockNetFetch.mockRejectedValueOnce(
			new TypeError("net::ERR_CONNECTION_REFUSED"),
		);

		await expect(
			fetchUserImage(undefined, "https://cdn.example.com/avatar.png"),
		).rejects.toThrow("ERR_CONNECTION_REFUSED");
	});

	it.each([301, 302, 303, 307, 308])(
		"returns null on HTTP %s redirect responses",
		async (status) => {
			mockNetFetch.mockResolvedValueOnce(
				new Response("", {
					status,
					headers: { location: "http://169.254.169.254/latest/meta-data/" },
				}),
			);

			expect(
				await fetchUserImage(undefined, "https://evil.example.com/avatar.png"),
			).toBeNull();
		},
	);

	it("returns null on opaque redirect responses", async () => {
		const response = new Response("", { status: 302 });
		Object.defineProperties(response, {
			type: { value: "opaqueredirect" },
			status: { value: 0 },
		});
		mockNetFetch.mockResolvedValueOnce(response);

		expect(
			await fetchUserImage(undefined, "https://evil.example.com/avatar.png"),
		).toBeNull();
	});

	it("streams valid public image responses", async () => {
		mockNetFetch.mockResolvedValueOnce(
			new Response(PNG_HEADER, {
				status: 200,
				headers: { "content-type": "image/png" },
			}),
		);

		const result = await fetchUserImage(
			undefined,
			"https://cdn.example.com/avatar.png",
		);
		expect(result?.mimeType).toBe("image/png");
		expect(await readStreamBytes(result!.stream)).toEqual(PNG_HEADER);
		expect(mockNetFetch).toHaveBeenCalledWith(
			"https://cdn.example.com/avatar.png",
			expect.objectContaining({ redirect: "manual" }),
		);
	});
});
